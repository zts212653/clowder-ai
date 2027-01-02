// Run AFTER Build-PC.ps1, against its generated TypeScript. No HDC, device,
// network or live files. This exercises ArkUI callbacks, not pixel layout.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileFunction } from 'node:vm';

if (!process.argv[2]) throw Error('Supply the local Project directory printed by Build-PC.ps1');
const generated = join(process.argv[2],
  'entry/build/default/cache/default/default@CompileArkTS/esmodule/debug/entry/src/main/ets');
const compiled = stripTypeScriptTypes(['Protocol', 'Fleet', 'Session', 'pages/Panel', 'pages/Pairing', 'pages/FixedProject',
  'pages/MemberLabels', 'pages/Index'].map(name =>
  readFileSync(join(generated, name + '.ts'), 'utf8')
    .replace(/^import [^;]+;\s*/gm, '').replace(/^export /gm, '')).join('\n'));
const settle = () => new Promise(resolve => setImmediate(resolve));
const ok = data => ({ status: 'ok', body: JSON.stringify(data) });
const proof = 'pc-36a194875efb2000';
const source = 'def sample(): pass';
const messages = [
  { role: 'user', text: '第一步' }, { role: 'agent', text: 'TEST_OK' },
  { role: 'user', text: '第二步' }, { role: 'agent', text: 'PROOF=' + proof },
  { role: 'user', text: '独立读取' }, { role: 'reviewer', text: 'REVIEW=' + proof }
];
function desk(phase) {
  const count = ['ready', 'writing', 'error'].includes(phase) ? 0 :
    ['written', 'reading'].includes(phase) ? 2 : phase === 'reviewed' ? 6 : 4;
  return ok({ v: 1, project: '离线示例项目', topic: '同一份报告', phase, messages: messages.slice(0, count),
    source: count >= 2 ? source : '', proof: count >= 4 ? proof : '' });
}

function windowFixture(width, height, ...replies) {
  const timers = new Map();
  const actions = [];
  const turns = [];
  const scrolls = [];
  const nodes = [];
  let active;
  let counter = 0;
  let create;
  class State {
    constructor(value) { this.value = value; }
    get() { return this.value; }
    set(value) { this.value = value; }
  }
  // Record each generated component callback. Reusing refresh() exercises
  // the binding after a state change without rebuilding its parent builder.
  class ViewPU {
    getUIContext() { return { getHostContext: () => ({}) }; }
    observeComponentCreation2(fn, type) {
      const render = initial => {
        const previous = active;
        const node = { type: type.name, refresh: () => render(false) };
        active = node;
        if (initial) nodes.push(node);
        fn(nodes.length, initial);
        active = previous;
        return node;
      };
      render(true);
    }
    ifElseBranchUpdateFunction(_branch, run) { run(); }
    forEachUpdateFunction(_id, items, draw, key) {
      const keys = items.map(key);
      assert.equal(new Set(keys).size, items.length);
      items.forEach(draw);
    }
  }
  class Scroller {
    scrollEdge(edge) { scrolls.push(edge); }
    scrollPage({ next }) { scrolls.push(next ? 'down' : 'up'); }
  }
  class LocalChannel {
    async send(route, _identity, _auth, turn) {
      actions.push(route);
      if (turn !== undefined) turns.push(turn);
      if (route === '/pair') return ok({ v: 1, session: randomBytes(32).toString('base64url') });
      return replies.shift();
    }
    cancel() {}
  }
  const bindings = {
    ViewPU, Scroller, LocalChannel, ObservedPropertyObjectPU: State, ObservedPropertySimplePU: State,
    registerNamedRoute(factory) { create = factory; },
    systemDateTime: { getUptime: () => 0, TimeType: {} },
    choosePair: async () => ({ v: 1, ticket: randomBytes(32).toString('base64url'), pin: 'test-pin', ca: 'test-ca' }),
    setTimeout(fn, ms) { timers.set(++counter, { fn, ms }); return counter; },
    clearTimeout(key) { timers.delete(key); }
  };
  for (const name of ['Alignment', 'BarState', 'ButtonType', 'Color', 'CopyOptions', 'Edge', 'EnterKeyType', 'FlexAlign',
    'FontWeight', 'FunctionKey', 'HorizontalAlign', 'ImageFit', 'KeyCode', 'KeyType', 'ModifierKey', 'TextAlign',
    'TextOverflow', 'TextSelectableMode', 'VerticalAlign', 'WordBreak']) {
    bindings[name] = new Proxy({}, { get: (_, key) => key });
  }
  for (const name of ['Blank', 'Button', 'Circle', 'Column', 'Divider', 'ForEach', 'If', 'Image',
    'LoadingProgress', 'Row', 'Scroll', 'Text', 'TextArea']) {
    bindings[name] = new Proxy({ name, pop() {}, canRetake: () => false }, {
      get: (target, key) => target[key] ?? ((...args) => {
        active[key] = args.length > 1 ? args : args[0];
      })
    });
  }
  compileFunction(compiled, Object.keys(bindings))(...Object.values(bindings));
  const page = create();
  const draw = () => {
    nodes.length = 0;
    page.initialRender();
    const ids = nodes.map(n => n.id).filter(Boolean);
    assert.equal(new Set(ids).size, ids.length, '窗口内元素 ID 不能重复');
  };
  const node = id => nodes.find(n => n.id === id);
  const button = id => nodes.find(n => n.type === 'Button' && n.id === id);
  const text = () => nodes.filter(n => n.type === 'Text').map(n => n.create).join('\n');
  const click = async id => {
    const b = button(id);
    assert.ok(b && b.enabled !== false, 'expected an available button ' + id);
    b.onClick();
    await settle();
    draw();
  };
  const key = async (code, modifiers = []) => {
    const shortcut = nodes.find(n => n.keyboardShortcut?.[0] === code)?.keyboardShortcut;
    assert.ok(shortcut, 'missing keyboard shortcut ' + code);
    assert.deepEqual(shortcut[1], modifiers);
    shortcut[2]();
    await settle();
    draw();
  };
  const fire = async ms => {
    const timer = [...timers].find(([, task]) => task.ms === ms);
    assert.ok(timer, 'missing scheduled action');
    timers.delete(timer[0]);
    timer[1].fn();
    await settle();
    draw();
  };
  draw();
  nodes[0].onAreaChange({}, { width, height });
  draw();
  return { page, nodes, actions, turns, scrolls, draw, node, button, text, click, key, fire };
}

for (const [width, height] of [[1090, 690], [460, 520]]) {
  test(width + 'vp | 三步流程、按钮刷新、快捷键和最终结果', async () => {
    const ui = windowFixture(width, height, ...['ready', 'writing', 'written', 'reading', 'reviewable',
      'reviewing', 'reviewed', 'reviewed'].map(desk));
    await ui.click('sandboxFile');
    await ui.click('cancel');
    await ui.click('pickFile');
    assert.deepEqual(ui.actions, []);
    await ui.click('connect');
    const write = ui.button('write');
    const read = ui.button('read');
    assert.equal(write.enabled, true);
    assert.equal(read.enabled, false);
    assert.equal(ui.button('review'), undefined);
    await ui.click('write');
    assert.equal(write.refresh().enabled, false);
    await ui.fire(1800);
    assert.equal(read.refresh().enabled, true);
    await ui.click('read');
    await ui.fire(1800);
    assert.match(ui.text(), /仅允许 OpenCode.*proof\.txt/);
    assert.equal(ui.button('review').enabled, true);
    assert.deepEqual(ui.actions, ['/pair', '/desk', '/write', '/desk', '/read', '/desk']);
    if (width === 460) {
      const header = ui.nodes.find(n => n.type === 'Row');
      const body = ui.nodes.find(n => n.type === 'Column' && typeof n.height === 'number');
      assert.equal(header.height + body.height, height, 'no forced outer overflow');
    }
    await ui.key('2', ['CTRL']);
    assert.ok(ui.text().includes(source));
    await ui.key('3', ['CTRL']);
    assert.ok(ui.text().includes(proof));
    const review = ui.button('review');
    await ui.click('review');
    assert.equal(review.refresh().enabled, false);
    assert.equal(ui.button('review'), undefined);
    assert.match(ui.text(), /OpenCode.*较久.*自动查询/);
    assert.ok(ui.text().includes(proof));
    await ui.fire(1800);
    assert.match(ui.text(), /复核通过.*编号一致/);
    assert.match(ui.text(), /Codex.*工具反馈[\s\S]*OpenCode.*独立复核\nREVIEW=pc-36a194875efb2000/);
    assert.equal(ui.button('review'), undefined);
    await ui.fire(50);
    assert.equal(ui.scrolls.at(-1), 'Bottom');
    ui.nodes.find(n => n.type === 'Scroll' && n.onSizeChange).onSizeChange();
    await ui.fire(50);
    assert.equal(ui.scrolls.at(-1), 'Bottom');
    await ui.key('2', ['CTRL']);
    await ui.key('F5');
    assert.ok(ui.text().includes(source));
    await ui.key('1', ['CTRL']);
    for (const direction of ['UP', 'DOWN']) {
      assert.equal(ui.nodes[0].onKeyEvent({ type: 'Down', keyCode: 'KEYCODE_PAGE_' + direction }), true);
    }
    assert.deepEqual(ui.scrolls.slice(-2), ['up', 'down']);
    assert.deepEqual(ui.actions.slice(6), ['/review', '/desk', '/desk']);
    ui.page.aboutToDisappear();
  });

  test(width + 'vp | 旧双步在第四条消息结束，不提供复核操作', async () => {
    const ui = windowFixture(width, height, desk('written'), desk('reading'), desk('done'));
    await ui.click('sandboxFile');
    await ui.click('connect');
    await ui.click('read');
    await ui.fire(1800);
    assert.match(ui.text(), /两步已完成/);
    assert.match(ui.text(), /对话 4/);
    assert.doesNotMatch(ui.text(), /OpenCode/);
    assert.equal(ui.button('review'), undefined);
    assert.equal(ui.button('write').enabled, false);
    assert.equal(ui.button('read').enabled, false);
    ui.page.aboutToDisappear();
  });

  test(width + 'vp | 复核中失联、GET 恢复、复核失败与撤销', async () => {
    const ui = windowFixture(width, height, desk('reviewable'), { status: 'offline' }, desk('reviewFailed'),
      { status: 'expired' });
    await ui.click('sandboxFile');
    await ui.click('connect');
    await ui.click('review');
    assert.match(ui.text(), /已锁定/);
    assert.doesNotMatch(ui.text(), /示例项目|pc-36a|TEST_OK/);
    assert.equal(ui.button('review'), undefined);
    await ui.click('retry');
    assert.match(ui.text(), /复核未通过/);
    assert.match(ui.text(), /本轮无法重试/);
    assert.match(ui.text(), /对话 4/);
    assert.equal(ui.button('review'), undefined);
    await ui.click('tab1');
    assert.ok(ui.text().includes(source));
    await ui.click('tab2');
    assert.ok(ui.text().includes(proof));
    await ui.key('F5');
    assert.match(ui.text(), /重新配对/);
    assert.doesNotMatch(ui.text(), /示例项目|pc-36a|TEST_OK/);
    assert.deepEqual(ui.actions, ['/pair', '/desk', '/review', '/desk', '/desk']);
    ui.page.aboutToDisappear();
  });
}

const members = 'claude codex antigravity pi kimi opencode deepseek grok devin gemini copilot cursor qwen codebuddy trae codearts'.split(' ');
const fleet = (items = [], found = ['pi', 'codex', 'codearts']) => ok({
  v: 2, phase: items.at(-1)?.state === 'busy' ? 'busy' : 'idle', seq: items.length,
  members: members.map(id => ({
    id, state: items.findLast(item => item.id === id && item.state !== 'busy')?.state ??
      (found.includes(id) ? 'found' : 'absent')
  })),
  messages: items
});
const probe = { seq: 1, id: 'codex', op: 'probe', text: '' };
const chat = { seq: 2, id: 'pi', op: 'chat', text: '中文🙂\n\t第二行' };
const busy = turn => ({ ...turn, state: 'busy', reply: '' });
const verified = { ...probe, state: 'verified', reply: '' };
const replied = { ...chat, state: 'replied', reply: '纯文本 <a href="example">示例</a>\n\n第二段' };
const enter = (ctrl, type = 'Down') => ({
  type, keyCode: 'KEYCODE_ENTER',
  getModifierKeyState(keys) { assert.deepEqual(keys, ['ctrl']); return ctrl; }
});
const connect = async ui => {
  await ui.click('sandboxFile');
  assert.deepEqual(ui.actions, []);
  await ui.click('connect');
  assert.deepEqual(ui.actions, ['/pair', '/desk']);
};
const select = async (ui, id) => {
  if (ui.button('members')) await ui.click('members');
  await ui.click('member-' + id);
};

const topics = (restored, ...items) => ok({ ...JSON.parse(fleet(items).body), v: 3, restored });
const t1 = { ...verified, topic: 1 };
const t2 = { ...replied, topic: 2 };
const t3 = { ...replied, seq: 3, topic: 1, text: '话题一的问题', reply: '第一组的回复' };

for (const [width, height] of [[1280, 720], [850, 620], [460, 520], [360, 480]]) {
  test(width + 'vp | v3 恢复后打开最后操作的话题，跨成员聚合历史、隔离输入和收件人', async () => {
    const ui = windowFixture(width, height, topics(3, t1, t2, t3), topics(3, t1, t2, t3));
    await connect(ui);
    assert.match(ui.text(), /已恢复 3 条/);
    assert.match(ui.node('currentTopic').create, /话题 1/);
    assert.ok(ui.node('result-1'));
    assert.equal(ui.node('reply-3').create, t3.reply);
    assert.equal(ui.node('turn-2'), undefined);
    assert.equal(ui.node('recipient').create, 'Pi');
    const input = ui.node('compose');
    input.onChange('留在一');
    await ui.click('topic-2');
    input.onChange('迟到的编辑');
    assert.equal(input.onKeyPreIme(enter(true)), false);
    assert.equal(ui.node('compose').create.text, '');
    assert.equal(ui.node('recipient').create, 'Pi');
    assert.equal(ui.node('turn-1'), undefined);
    assert.equal(ui.node('turn-3'), undefined);
    assert.equal(ui.node('reply-2').create, t2.reply);
    await select(ui, 'codex');
    ui.node('compose').onChange('留在二');
    await ui.key('F5');
    await ui.click('topic-1');
    assert.equal(ui.node('recipient').create, 'Pi');
    assert.equal(ui.node('compose').create.text, '留在一');
    await select(ui, 'codex');
    assert.equal(ui.node('compose').create.text, '');
    assert.equal(ui.node('reply-3').create, t3.reply);
    await ui.click('topic-2');
    assert.equal(ui.node('recipient').create, 'Codex');
    assert.equal(ui.node('compose').create.text, '留在二');
    assert.deepEqual(ui.actions, ['/pair', '/desk', '/desk']);
    ui.page.aboutToDisappear();
  });
}

test('v3 新话题只在首次操作后建立，切换时保留已有草稿和独立选择，按全局序号提交', async () => {
  const ui = windowFixture(1090, 690, topics(0), topics(0, busy(t1)), topics(0, t1),
    topics(0, t1, busy(t2)), topics(0, t1, t2));
  await connect(ui);
  assert.match(ui.text(), /已启用保存/);
  assert.equal(ui.button('newTopic').enabled, false);
  assert.equal(ui.button('topic-2'), undefined);
  ui.node('compose').onChange('检测不清空草稿');
  await ui.click('probe');
  assert.equal(ui.button('newTopic').enabled, false);
  await ui.fire(1800);
  assert.equal(ui.node('compose').create.text, '检测不清空草稿');
  await ui.click('newTopic');
  assert.equal(ui.button('newTopic').enabled, false);
  assert.match(ui.node('currentTopic').create, /话题 2/);
  assert.equal(ui.node('turn-1'), undefined);
  await select(ui, 'pi');
  ui.node('compose').onChange(t2.text);
  await ui.click('topic-1');
  assert.equal(ui.node('compose').create.text, '检测不清空草稿');
  await ui.click('newTopic');
  assert.equal(ui.node('recipient').create, 'Pi');
  assert.equal(ui.node('compose').create.text, t2.text);
  assert.deepEqual(ui.actions, ['/pair', '/desk', '/turn', '/desk']);
  await ui.click('send');
  assert.equal(ui.node('compose').create.text, '');
  await ui.click('topic-1');
  assert.match(ui.text(), /话题 2.*Pi/);
  assert.equal(ui.button('send').enabled, false);
  await ui.fire(1800);
  assert.match(ui.node('currentTopic').create, /话题 1/);
  assert.equal(ui.node('turn-2'), undefined);
  assert.equal(ui.node('compose').create.text, '检测不清空草稿');
  await ui.click('topic-2');
  assert.equal(ui.node('reply-2').create, t2.reply);
  assert.equal(ui.node('turnCount').create, '2 / 12 次');
  assert.deepEqual(ui.turns, [{ ...probe, topic: 1 }, { ...chat, topic: 2 }]);
  ui.page.aboutToDisappear();
});

test('v3 隐藏后清空全部草稿，重连只读，临时模式持续标明，改变窗口尺寸保留选择', async () => {
  const ui = windowFixture(360, 480, topics(-1), topics(-1, busy(t1)), topics(-1, t1));
  await connect(ui);
  assert.match(ui.node('restoreStatus').create, /临时模式/);
  ui.node('compose').onChange('隐藏时清空');
  await ui.click('probe');
  ui.page.onPageHide();
  ui.page.onPageShow();
  ui.draw();
  assert.equal(ui.node('restoreStatus'), undefined);
  assert.equal(ui.node('currentTopic'), undefined);
  await ui.click('retry');
  assert.equal(ui.node('compose').create.text, '');
  assert.match(ui.node('restoreStatus').create, /临时模式/);
  await ui.click('newTopic');
  ui.node('compose').onChange('话题二的正文');
  ui.nodes[0].onAreaChange({}, { width: 1160, height: 690 });
  ui.draw();
  assert.equal(ui.node('compose').create.text, '话题二的正文');
  ui.page.onPageHide();
  ui.draw();
  assert.ok(ui.page.drafts.every(s => !s));
  assert.equal(ui.node('history'), undefined);
  assert.deepEqual(ui.actions, ['/pair', '/desk', '/turn', '/desk']);
  ui.page.aboutToDisappear();
});

test('v3 六个话题均可浏览，恢复的历史也计入 12 次上限，不能通过重启同一存档重置', async () => {
  for (const count of [6, 12]) {
    const all = Array.from({ length: count }, (_, i) => ({ ...t1, topic: 1 + i % 6, seq: i + 1 }));
    const ui = windowFixture(360, 480, topics(count, ...all));
    await connect(ui);
    assert.ok(ui.node('restoreStatus'));
    assert.equal(ui.button('newTopic').enabled, false);
    for (let i = 1; i <= 6; i++) {
      await ui.click('topic-' + i);
      assert.ok(ui.node('result-' + i));
      assert.equal(ui.nodes.filter(n => n.id?.startsWith('turn-')).length, count / 6);
      assert.equal(ui.button('probe').enabled, count < 12);
      assert.equal(ui.node('compose').enabled, count < 12);
    }
    if (count === 12) assert.doesNotMatch(ui.text(), /重新启动并配对后可继续/);
    assert.deepEqual(ui.actions, ['/pair', '/desk']);
    ui.page.aboutToDisappear();
  }
});

test('v3 区分从存档恢复的成员结果，换话题不会把别处的结果误认成本次回复', async () => {
  const send = { ...chat, topic: 2, seq: 3, text: '新问题' };
  const done = { ...send, state: 'replied', reply: '本次回复' };
  const ui = windowFixture(1280, 720, topics(2, t1, t2), topics(2, t1, t2, busy(send)), topics(2, t1, t2, done));
  await connect(ui);
  assert.match(ui.node('memberNote').create, /历史|上次/);
  assert.doesNotMatch(ui.node('memberNote').create, /本轮回复/);
  ui.node('compose').onChange(send.text);
  assert.equal(ui.button('send').refresh().enabled, true);
  ui.draw();
  await ui.click('send');
  await ui.fire(1800);
  assert.match(ui.node('memberNote').create, /本轮回复/);
  await ui.key('1', ['CTRL']);
  await select(ui, 'pi');
  assert.match(ui.node('memberNote').create, /话题 2/);
  assert.equal(ui.node('reply-3'), undefined);
  await ui.key('2', ['CTRL']);
  assert.equal(ui.node('reply-3').create, done.reply);
  assert.match(ui.node('restoreStatus').create, /已恢复 2 条/);
  ui.page.aboutToDisappear();
});

test('v3 恢复同一收件人、同一话题后旧输入法回调不能修改草稿或提交，关闭窗口释放正文', async () => {
  const ui = windowFixture(850, 620, topics(2, t1, t2), topics(2, t1, t2));
  await connect(ui);
  const old = ui.node('compose');
  old.onChange('离开前');
  ui.page.onPageHide();
  ui.page.onPageShow();
  ui.draw();
  await ui.click('retry');
  assert.equal(ui.node('compose').create.text, '');
  ui.node('compose').onChange('只在本地');
  old.onChange('上个窗口的输入');
  assert.equal(ui.node('compose').refresh().create.text, '只在本地');
  assert.equal(old.onKeyPreIme(enter(true)), false);
  await ui.key('N', ['CTRL']);
  assert.match(ui.node('currentTopic').create, /话题 3/);
  assert.deepEqual(ui.actions, ['/pair', '/desk', '/desk']);
  ui.page.aboutToDisappear();
  assert.ok(ui.page.drafts.every(s => !s));
  assert.deepEqual(ui.page.screen.fleet.messages, []);
});

test('v3 话题列表和窄窗切换条使用独立容器，可通过快捷键返回空话题', async () => {
  const ui = windowFixture(1150, 740, topics(1, t1));
  await connect(ui);
  assert.ok(ui.node('topicList'));
  assert.equal(ui.node('topicStrip'), undefined);
  await ui.key('N', ['CTRL']);
  ui.nodes[0].onAreaChange({}, { width: 460, height: 520 });
  ui.draw();
  assert.ok(ui.node('topicStrip'));
  assert.equal(ui.node('topicList'), undefined);
  await ui.key('1', ['CTRL']);
  assert.equal(ui.button('topic-2'), undefined);
  await ui.key('N', ['CTRL']);
  assert.match(ui.node('currentTopic').create, /话题 2/);
  assert.equal(ui.button('newTopic').enabled, false);
  assert.deepEqual(ui.actions, ['/pair', '/desk']);
  ui.page.aboutToDisappear();
});

for (const [width, height] of [[1090, 690], [460, 520], [360, 480]]) {
  test(width + 'vp | 16 成员、缺项禁用、轮询后原按钮更新、草稿隔离、键盘发送和历史', async () => {
    const ui = windowFixture(width, height, fleet(), fleet([busy(probe)]), fleet([verified]),
      fleet([verified, busy(chat)]), fleet([verified, replied]), fleet([verified, replied]));
    await connect(ui);
    assert.equal(ui.node('recipient').create, 'Codex');
    assert.match(ui.text(), /尚未验证协议和模型/);
    assert.equal(ui.button('write'), undefined);
    assert.equal(ui.button('send').enabled, false);
    const recipient = ui.node('recipient');
    const status = ui.node('memberStatus');
    const check = ui.button('probe');
    if (width < 780) {
      await ui.key('M', ['CTRL']);
      assert.equal(ui.node('compose'), undefined);
      await ui.key('ESC');
      await ui.click('members');
    }
    assert.deepEqual(ui.nodes.filter(n => n.type === 'Button' && n.id.startsWith('member-')).map(n => n.id),
      members.map(id => 'member-' + id));
    assert.match(ui.text(), /Kimi Code\nkimi\s+·\s+ACP \/ Wire/);
    const codexBadge = ui.node('state-codex');
    await ui.click('member-claude');
    assert.equal(check.refresh().enabled, false);
    assert.equal(ui.node('compose').enabled, false);
    assert.equal(recipient.refresh().create, 'Claude Code');
    assert.equal(status.refresh().create, '未找到');
    await select(ui, 'codex');
    assert.equal(check.refresh().enabled, true);
    ui.node('compose').onChange('保留给第一位');
    await ui.click('probe');
    assert.equal(ui.node('memberStatus').create, '处理中');
    assert.equal(codexBadge.refresh().create, '处理中');
    assert.equal(check.refresh().enabled, false);
    assert.equal(ui.button('send').enabled, false);
    assert.equal(ui.node('compose').enabled, false);
    await ui.fire(1800);
    assert.equal(check.refresh().enabled, true);
    assert.equal(codexBadge.refresh().create, '协议已响应');
    assert.match(ui.node('result-1').create, /尚未验证模型/);
    assert.equal(ui.node('compose').create.text, '保留给第一位');
    const previousInput = ui.node('compose');
    await select(ui, 'pi');
    previousInput.onChange('迟到的编辑');
    assert.equal(previousInput.onKeyPreIme(enter(true)), false);
    assert.equal(ui.node('compose').create.text, '');
    const send = ui.button('send');
    const input = ui.node('compose');
    assert.equal(input.enableAutoFill, false);
    assert.equal(input.enterKeyType, 'NEW_LINE');
    for (const bad of [' \t\n', '🙂'.repeat(257), '\u0000', '\r', '\ud800']) {
      input.onChange(bad);
      assert.equal(send.refresh().enabled, false);
      input.onKeyPreIme(enter(true));
    }
    assert.equal(ui.turns.length, 1);
    input.onChange(chat.text);
    assert.equal(send.refresh().enabled, true);
    assert.match(ui.node('draftHint').refresh().create, /21 \/ 1024/);
    assert.equal(input.onKeyPreIme(enter(false)), false);
    assert.equal(input.onKeyPreIme(enter(true, 'Up')), false);
    assert.equal(ui.turns.length, 1);
    assert.equal(input.onKeyPreIme(enter(true)), true);
    send.onClick();
    await settle();
    ui.draw();
    assert.equal(send.refresh().enabled, false);
    assert.deepEqual(ui.turns, [probe, chat]);
    assert.equal(ui.node('compose').create.text, '');
    assert.equal(ui.node('text-2').create, chat.text);
    assert.equal(ui.node('reply-2'), undefined);
    await ui.fire(1800);
    assert.equal(status.refresh().create, '已收到回复');
    assert.equal(ui.node('text-2').enableDataDetector, false);
    assert.equal(ui.node('reply-2').create, replied.reply);
    assert.equal(ui.node('reply-2').enableDataDetector, false);
    await ui.fire(50);
    assert.equal(ui.scrolls.at(-1), 'Bottom');
    await select(ui, 'codex');
    assert.equal(ui.node('compose').create.text, '保留给第一位');
    assert.equal(ui.node('memberStatus').create, '协议已响应');
    assert.equal(ui.node('reply-2').create, replied.reply);
    await ui.key('F5');
    assert.equal(ui.node('turnCount').create, '2 / 12 次');
    assert.deepEqual(ui.actions, ['/pair', '/desk', '/turn', '/desk', '/turn', '/desk', '/desk']);
    ui.page.aboutToDisappear();
  });
}

test('窄屏切至宽屏后仍可发消息。断线和后台均隐藏内容，重试只有 GET', async () => {
  const first = { ...chat, seq: 1, text: '临时的测试消息' };
  const final = { ...first, state: 'replied', reply: '已处理' };
  const ui = windowFixture(460, 520, fleet(), { status: 'timeout' }, fleet([final]), fleet([final]),
    ok({ v: 1, revoked: true }));
  await connect(ui);
  await select(ui, 'pi');
  ui.node('compose').onChange(first.text);
  ui.nodes[0].onAreaChange({}, { width: 960, height: 600 });
  ui.draw();
  assert.equal(ui.node('recipient').create, 'Pi');
  assert.equal(ui.node('compose').create.text, first.text);
  assert.ok(ui.button('member-pi'));
  await ui.click('send');
  assert.match(ui.text(), /工作台已锁定/);
  assert.equal(ui.node('compose'), undefined);
  assert.equal(ui.node('roster'), undefined);
  assert.equal(ui.node('history'), undefined);
  assert.equal(ui.page.drafts.every(text => text === ''), true);
  await ui.click('retry');
  assert.equal(ui.node('reply-1').create, final.reply);
  assert.equal(ui.node('recipient').create, 'Pi');
  ui.node('compose').onChange('未发草稿');
  ui.page.onPageHide();
  ui.page.onPageShow();
  ui.draw();
  assert.doesNotMatch(ui.text(), /已处理|临时的测试消息|未发草稿/);
  assert.equal(ui.page.drafts.every(text => text === ''), true);
  assert.deepEqual(ui.actions, ['/pair', '/desk', '/turn', '/desk']);
  await ui.click('retry');
  await ui.click('revoke');
  assert.match(ui.text(), /服务端已解除配对/);
  assert.deepEqual(ui.actions, ['/pair', '/desk', '/turn', '/desk', '/desk', '/revoke']);
  assert.deepEqual(ui.turns, [first]);
  ui.page.aboutToDisappear();
});

test('全员缺项时可逐项查看，但没有可用的检测或发送入口', async () => {
  const ui = windowFixture(920, 650, fleet([], []));
  await connect(ui);
  assert.match(ui.text(), /找到 0 \/ 16/);
  assert.match(ui.text(), /未找到成员程序/);
  for (const member of members) {
    await select(ui, member);
    assert.equal(ui.node('memberStatus').create, '未找到');
    for (const key of ['compose', 'probe', 'send']) assert.equal(ui.node(key).enabled, false);
    ui.button('probe').onClick();
    ui.button('send').onClick();
  }
  assert.deepEqual(ui.actions, ['/pair', '/desk']);
  ui.page.aboutToDisappear();
});

test('所有检测结果有明确提示，第 12 次完成后保留全部历史，禁用编辑和提交', async () => {
  const all = [];
  const frames = [fleet()];
  const states = ['auth', 'blocked', 'failed', 'verified'];
  const labels = ['需登录或配置', '权限受限', '调用未通过', '协议已响应'];
  for (let i = 0; i < 12; i++) {
    const turn = { ...probe, seq: i + 1 };
    frames.push(fleet([...all, busy(turn)]));
    all.push({ ...turn, state: states[i % 4], reply: '' });
    frames.push(fleet(all));
  }
  const ui = windowFixture(460, 520, ...frames);
  await connect(ui);
  for (let i = 0; i < 12; i++) {
    await ui.click('probe');
    assert.equal(ui.button('send').enabled, false);
    await ui.fire(1800);
    assert.equal(ui.node('memberStatus').create, labels[i % 4]);
    assert.ok(ui.node('result-' + (i + 1)));
  }
  assert.match(ui.text(), /已满 12 次/);
  assert.equal(ui.nodes.filter(n => n.id?.startsWith('turn-')).length, 12);
  assert.equal(ui.node('compose').enabled, false);
  assert.equal(ui.button('send').enabled, false);
  assert.equal(ui.button('probe').enabled, false);
  assert.equal(ui.button('refresh').enabled, true);
  assert.equal(ui.turns.length, 12);
  ui.page.aboutToDisappear();
});

test('忙碌时切换查看其他成员，正在等待的请求和返回历史仍标明原收件人', async () => {
  const late = Promise.withResolvers();
  const ui = windowFixture(1024, 640, fleet(), fleet([busy(probe)]), late.promise, ok({ v: 1, revoked: true }));
  await connect(ui);
  await ui.click('probe');
  await select(ui, 'pi');
  assert.match(ui.text(), /等待 Codex 返回/);
  assert.equal(ui.node('recipient').create, 'Pi');
  assert.equal(ui.button('probe').enabled, false);
  await ui.fire(1800);
  assert.equal(ui.button('refresh').enabled, false);
  await ui.click('revoke');
  late.resolve(fleet([verified]));
  await settle();
  ui.draw();
  assert.match(ui.text(), /已分派的工作可能仍在运行/);
  assert.equal(ui.node('history'), undefined);
  assert.deepEqual(ui.actions, ['/pair', '/desk', '/turn', '/desk', '/revoke']);
  ui.page.aboutToDisappear();
});
