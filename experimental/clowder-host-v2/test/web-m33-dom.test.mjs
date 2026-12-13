import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createKernel } from '../src/kernel/index.mjs';
import { withDefaults } from '../src/web/setup.js';
import { quoteText, replyText } from '../src/web/message-info.js';
import { bindRoom } from '../src/web/room.js';
import { bindCouncil } from '../src/web/council.js';
import { bindHistory } from '../src/web/archive.js';
import { excerptSelector, sources, wrapLines } from '../src/web/archive-output.js';
import { drawNavigation } from '../src/web/navigation.js';
import { drawLive } from '../src/web/live.js';

const markup = readFileSync(new URL('../src/web/index.html', import.meta.url), 'utf8');

// Use the shipped IDs and real click handlers. No browser, host or provider.
function surface(t) {
  const before = globalThis.document;
  t.after(() => { if (before) globalThis.document = before; else delete globalThis.document; });
  class Node {
    childNodes = [];
    dataset = {};
    attributes = new Map();
    events = new Map();
    value = '';
    constructor(tag) { this.tag = tag; }
    get valueAsNumber() { return Number(this.value); }
    get children() { return this.childNodes.filter(item => item instanceof Node); }
    get childElementCount() { return this.children.length; }
    get lastElementChild() { return this.children.at(-1); }
    get textContent() { return this.childNodes.map(item => item?.textContent ?? item).join(''); }
    set textContent(value) { this.replaceChildren(String(value ?? '')); }
    setAttribute(key, value) { this.attributes.set(key, value); }
    removeAttribute(key) { this.attributes.delete(key); }
    getAttribute(key) { return this.attributes.get(key); }
    append(...nodes) {
      for (const child of nodes) {
        if (child instanceof Node) {
          child.parentElement = this;
          if (child.tag === 'option' && (child.selected || !this.childNodes.length)) this.value = child.value;
        }
        this.childNodes.push(child);
      }
    }
    replaceChildren(...nodes) { this.childNodes = []; this.append(...nodes); }
    insertBefore(child, next) {
      child.remove();
      child.parentElement = this;
      this.childNodes.splice(next ? this.childNodes.indexOf(next) : this.childNodes.length, 0, child);
    }
    remove() {
      if (!this.parentElement) return;
      const parent = this.parentElement;
      parent.childNodes = parent.childNodes.filter(item => item !== this);
      this.parentElement = null;
    }
    focus() { document.activeElement = this; }
    scrollIntoView() {}
    addEventListener(type, f) { this.events.set(type, f); }
    showModal() { this.open = true; }
    close() { this.open = false; this.onclose?.(); this.events.get('close')?.(); }
    matches(tag) {
      if (tag === '[data-key]') return this.dataset.key != null;
      if (tag === 'details[open]') return this.tag === 'details' && !!this.open;
      if (tag.startsWith('.')) return this.className?.split(' ').includes(tag.slice(1));
      return this.tag === tag;
    }
    closest(tag) { return this.matches(tag) ? this : this.parentElement?.closest(tag); }
    descendants() { return this.children.flatMap(node => [node, ...node.descendants()]); }
    contains(node) { return this === node || this.descendants().includes(node); }
    querySelectorAll(tags) { return this.descendants().filter(node => tags.split(',').some(tag => node.matches(tag))); }
    querySelector(tags) { return this.querySelectorAll(tags)[0]; }
    named(name) { return this.descendants().find(node => node.name === name); }
    action(type) { return this.descendants().find(node => node.dataset.action === type); }
  }
  const body = new Node('body');
  const id = key => body.descendants().find(node => node.id === key);
  for (const [, tag, key] of markup.matchAll(/<(\w+)[^>]*\bid="([^"]+)"/g)) body.append(Object.assign(new Node(tag), { id: key }));
  globalThis.document = { body, documentElement: { lang: 'zh-CN' }, activeElement: body, createElement: tag => new Node(tag), getElementById: id };
  const thread = {
    id: 'here', name: 'Chat', projectId: 'p', role: 'owner', progress: [], queue: { revision: 2, items: [] }, canStop: false,
    artifacts: [], messages: [], turns: [], members: ['a', 'b', 'c', 'tool'].map(id => ({ id, name: id, carrier: id === 'tool' ? 'mcp' : 'cli' })),
    council: { tasks: [], approvals: [], muted: false },
  };
  const model = { thread, projects: [{ id: 'p', threads: [thread, { id: 'other', name: 'Other', role: 'owner' }] }],
    inbox: { items: [], unread: 0, pending: 0 } };
  const commands = [], calls = [], store = new Map();
  const services = {
    document, getModel: () => model, t: key => key, welcome: () => new Node('p'), showError: error => assert.ifError(error),
    storage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) },
    api: async (path, fields) => { calls.push([path, fields]); return {}; },
    command: async (type, fields) => { commands.push([type, fields]); return {}; },
  };
  return { id, thread, model, services, commands, calls, store };
}

test('completed literal examples and multi-line explanations are not masked as actions',()=>{
  for(const text of ['如下：\n<council>{"topic":"example"}</council>', '定义<council>{"key":"value"}\n请保留下文。',
    '示例\n<council>{"action":"question"}\n不要丢失后文。','比较条件 x<c',
    '示例\n<council>{无效}</council>']) {
    assert.equal(quoteText({role:'assistant',status:'completed',text}),text);
  }
});
test('an accepted action-only review has readable history and replay, never inferred from a raw directive',async t=>{
  const {id,thread,services}=surface(t);
  const text='实测三组数据均一致';
  const raw='<council>{"action":"pass","text":"'+text+'"}</council>';
  const assistant={id:'r',role:'assistant',turnId:'t',memberId:'a',status:'completed',text:raw};
  const recorded={type:'response',status:'completed',responseId:'r',action:'pass',stage:'review',text};
  thread.messages=[assistant];
  thread.council.tasks=[{history:[{...recorded,responseId:'elsewhere',text:'其他答复'}]}];
  assert.doesNotMatch(quoteText(assistant,thread),/实测|其他答复|council/);
  thread.council.tasks[0].history.push(recorded);
  assert.equal(quoteText(assistant,thread),text);
  assert.equal(quoteText({...assistant,outcome:recorded}),text);
  const publicView={role:'reader',messages:[{...assistant,outcome:recorded}]};
  assert.equal(quoteText(assistant,publicView),text);
  assert.doesNotMatch(quoteText({...assistant,id:'different'},publicView),/实测|council/);
  services.api=async()=>({messages:[{...assistant}]});
  bindHistory(services);
  id('history-open').onclick();
  const history=id('history-dialog');
  assert.equal(history.querySelector('.record-body').textContent,text);
  await history.action('archive.replay').onclick();
  assert.match(id('replay-dialog').textContent,/实测三组数据均一致/);
  assert.doesNotMatch(id('replay-dialog').textContent,/council|其他答复/);
  assert.equal(assistant.text,raw);
});
test('a completed comparison stays visible on the progress board',async t=>{
  const {thread,services}=surface(t);
  const {progressRow}=await import('../src/web/live.js');
  const completed={id:'r',turnId:'t',memberId:'a',status:'completed',role:'assistant',text:'比较条件 x<c',events:[]};
  assert.match(progressRow(thread,completed,services.command,services.showError,true).querySelector('.job-description').textContent,/x<c/);
});
test('a streaming discussion shows one readable answer, while the board, trace and stop action remain available',async t=>{
  const {id,thread,services}=surface(t);
  const {progressRow}=await import('../src/web/live.js');
  const running={id:'r',turnId:'t',memberId:'a',status:'running',role:'assistant',canStop:true,
    text:'回答问题。\n**买现成的花费',events:[]};
  thread.messages=[running];
  thread.progress=[running];
  drawLive(thread,services.command,services.showError);
  const live=id('live-actions');
  const label=live.querySelector('.job-description');
  assert.doesNotMatch(label.textContent+label.title,/回答问题|花费|\*\*/);
  assert.match(label.textContent,/运行中/);
  assert.ok(live.action('turn.stop'));
  assert.match(live.querySelector('.job-trace').textContent,/回答问题/);
  assert.match(progressRow(thread,running,services.command,services.showError,true).querySelector('.job-description').textContent,/回答问题/);
});

test('unfinished emphasis stays readable during streaming without altering code or completed literals',t=>{
  const {id,thread,services}=surface(t);
  const room=bindRoom(services);
  const show=(text,status='running')=>{
    thread.messages=[{id:'r',turnId:'t',memberId:'a',role:'assistant',status,text}];
    room.render(thread);
    assert.equal(thread.messages[0].text,text);
    return id('messages');
  };
  for (const source of ['**买现成的花费','**1.','**建议*','开头 **12 元','**完整**\n**预算']){
    const feed=show(source);
    assert.doesNotMatch(feed.textContent,/\*/);
    assert.ok(feed.textContent.includes(source.replaceAll('*','').split('\n').at(-1)));
  }
  for(const source of ['2 ** 3','\x60**例子\x60','\x60\x60\x60\n**例子','\\**文字'])assert.ok(show(source).textContent.includes('**'));
  assert.ok(show('**未闭合','completed').textContent.includes('**未闭合'));
  assert.equal(show('**买现成的花费**','completed').querySelector('b').textContent,'买现成的花费');
});

test('C21 waits for an unfinished numbered list marker and never drops ordinary digits',async t=>{
  const {visibleProse}=await import('../scripts/m33-evidence.mjs');
  surface(t);
  const rect=()=>({width:80,height:30,top:0,bottom:30});
  const p={tagName:'P',innerText:'这棵古树在过去 726 年里生长缓慢。\n1.',checkVisibility:()=>true,getBoundingClientRect:rect};
  document.querySelector=()=>({getBoundingClientRect:rect,querySelectorAll:()=>[p]});
  assert.equal(visibleProse({id:'r',live:true}),'');
  assert.equal(visibleProse({id:'r',live:false}),'这棵古树在过去726年里生长缓慢1');
  p.innerText='这棵古树在过去 726 年里生长缓慢。\n1.5 倍。';
  assert.equal(visibleProse({id:'r',live:true}),'这棵古树在过去726年里生长缓慢15倍');
});

test('C21 cancellation retains the full rendered selection, including an ordered list and ordinary digits',async t=>{
  const {renderMarkdown}=await import('../src/web/message-info.js');
  const {renderedSample,sha}=await import('../scripts/m33-evidence.mjs');
  const {id}=surface(t);
  const shown=source=>{
    const card=id('messages');
    card.replaceChildren();
    renderMarkdown(card,source,(tag,text)=>Object.assign(document.createElement(tag),{textContent:text}));
    return card.textContent.replace(/[^\p{L}\d]/gu,'');
  };
  const raw='**树木的环球巡游**\n1. 这棵古树在过去 726 年里生长缓慢。';
  const before=shown(raw);
  const after=shown(raw+'\n2. 新的枝叶还在长。');
  assert.equal(before,'树木的环球巡游这棵古树在过去726年里生长缓慢');
  assert.throws(()=>renderedSample(before,raw.replace(/[^\p{L}\d]/gu,'')),/Visible text lost/);
  assert.equal(renderedSample(before,after).match,sha(before));
  assert.throws(()=>renderedSample(before,after.replace('726','76')),/Visible text lost/);
  assert.throws(()=>renderedSample(before,after.replace('缓慢','迅速')),/Visible text lost/);
  assert.throws(()=>renderedSample(before,after.replace('巡游','')),/Visible text lost/);
});

test('queue and running controls are rendered strictly by projected ID and capabilities', async t => {
  const { id, thread, services, commands } = surface(t);
  const delivered = { id: 'sent', text: 'same', role: 'user', turnId: 't', status: 'delivered' };
  thread.messages.push(delivered);
  thread.turns.push({ id: 't', status: 'queued', targets: [] });
  thread.queue.items = ['next', 'later'].map(id => ({ id, text: 'same', targets: ['a'], status: 'queued', canEdit: true, canWithdraw: true, canSteer: true }));
  const progress = { id: 'reply', turnId: 't', memberId: 'a', status: 'backoff', reason: 'retry', retryAt: 1999999999000, canStop: true,
    events: [{ type: 'thinking', result: 'private thoughts' }, { type: 'tool.result', result: 'public result' }] };
  thread.progress = [progress];
  thread.canStop = true;
  const room = bindRoom(services);
  room.render(thread);
  const draw = () => drawLive(thread, services.command, services.showError);
  draw();
  const live = id('live-actions');
  assert.equal(id('messages').children.length, 1);
  assert.equal(id('messages').children[0].dataset.message, 'sent');
  assert.deepEqual(live.children.map(node => node.dataset.queueId || node.dataset.progressId), ['next', 'later', 'reply']);
  assert.match(live.textContent, /等待重试/);
  assert.match(live.textContent, /public result/);
  assert.doesNotMatch(live.textContent, /private thoughts/);
  assert.ok(!live.action('turn.append'));
  assert.equal(id('stop').hidden, false);
  assert.equal(id('send').hidden, false);
  await live.action('queue.edit').onclick();
  const edit = id('action-dialog');
  edit.named('text').value = 'updated';
  await edit.action('queue.edit').onclick();
  await live.action('queue.reorder').onclick();
  await live.action('queue.steer').onclick();
  await live.action('queue.withdraw').onclick();
  await live.action('turn.stop').onclick();
  assert.deepEqual(commands, [
    ['queue.edit', { revision: 2, messageId: 'next', text: 'updated' }],
    ['queue.reorder', { revision: 2, order: ['later', 'next'] }],
    ['queue.steer', { revision: 2, messageId: 'next' }], ['queue.withdraw', { revision: 2, messageId: 'next' }],
    ['turn.stop', { turnId: 't', memberId: 'a' }],
  ]);
  thread.queue.items = [];
  thread.progress = [{ ...progress, status: 'running', canAppend: true, canSteer: true }];
  draw();
  for (const type of ['turn.append', 'turn.steer']) {
    await live.action(type).onclick();
    const dialog = id('action-dialog');
    dialog.named('text').value = 'new context';
    await dialog.action(type).onclick();
    assert.deepEqual(commands.at(-1), [type, { turnId: 't', memberId: 'a', text: 'new context' }]);
  }
  thread.progress = [{ ...progress, status: 'canceled', canStop: false }];
  thread.canStop = false;
  draw();
  room.render(thread);
  assert.equal(live.hidden, true);
  assert.equal(id('stop').hidden, true);
  assert.equal(id('messages').children.length, 1);
});

test('composer saves private draft and submits urgent direct send, never exposing it through public draft text or mounted triggers', async t => {
  const { id, thread, services, calls, commands, store } = surface(t);
  const room = bindRoom(services);
  room.render(thread);
  const privacy = id('private-to');
  assert.deepEqual(privacy.children.map(row => row.value), ['', 'a', 'b', 'c']);
  privacy.value = 'b';
  privacy.onchange();
  id('urgent').checked = true;
  id('text').value = 'sensitive';
  id('text').oninput();
  assert.equal(id('discuss').hidden, true);
  assert.equal(id('composer-tools').hidden, true);
  assert.equal(room.composer.text(), '');
  assert.equal(store.get('draft:here'), undefined);
  await room.composer.saveBeforeSwitch();
  const payload = calls.at(-1)[1];
  assert.equal(payload.type, 'draft.save');
  assert.equal(payload.privateTo, 'b');
  assert.equal(payload.mode, 'direct');
  assert.deepEqual(payload.targets, ['b']);
  id('compose').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commands[0][1].privateTo, 'b');
  assert.equal(commands[0][1].priority, 'urgent');
  assert.deepEqual(commands[0][1].targets, ['b']);
  assert.equal(id('text').value, '');
  const withoutB = { ...thread, members: thread.members.filter(m => m.id !== 'b') };
  room.render(withoutB);
  id('text').value = 'still private';
  assert.equal(room.updateComposer().privateTo, 'b');
  assert.ok(id('send').disabled);
});

test('a structured decision displays the review evidence once and retains its source message', t => {
  const { id, thread, services } = surface(t);
  const text = '等值比较为真，返回左值五';
  const raw = '<council>' + JSON.stringify({ action: 'pass', text }) + '</council>';
  thread.messages.push({ id: 'review', memberId: 'c', role: 'assistant', text: raw, turnId: 'work', status: 'completed' });
  thread.council.tasks = [{ history: [{ type: 'response', stage: 'review', responseId: 'review', action: 'pass', text }] }];
  bindRoom(services).render(thread);
  const visible = id('messages').textContent;
  assert.equal(visible.split(text).length, 2);
  assert.doesNotMatch(visible, /<council>|"action":/);
  assert.equal(thread.messages[0].text, raw);
});

for (const [stage, action, status, expected, english] of [
  ['review', 'pass', 'completed', '通过', 'Passed'],
  ['test', 'fail', 'completed', '未通过', 'Failed'],
  ['review', undefined, 'completed', '未提交有效判定', 'Missing decision'],
  ['test', 'handoff', 'completed', '未提交有效判定', 'Missing decision'],
  ['test', undefined, 'canceled', 'v2.canceled', 'v2.canceled'],
]) test('response and responsibility history show the recorded decision for '+[stage,action,status].join('/'), t => {
  const { id, thread, services } = surface(t);
  const text = '4 和 4 返回 4';
  const raw = action ? '<council>' + JSON.stringify({ action, text }) + '</council>' : '口头 pass。' + text;
  const step = { type:'response', stage, responseId:'review', ownerType:'member', ownerId:'b', status, action, text };
  thread.messages.push({ id:'review', memberId:'b', role:'assistant', text:raw, turnId:'work', status });
  thread.council.tasks = [{ id:'one', kind:'workflow', text:'独立检查', ownerType:'member', ownerId:'b', stage,
    status:'active', actions:[], revision:1, branches:[], history:[step] }];
  for (const [lang, label] of [['zh-CN',expected], ['en',english]]) {
    document.documentElement.lang = lang;
    bindRoom(services).render(thread);
    const header = id('messages').querySelector('strong').querySelector('span');
    assert.equal(header.textContent, label);
    bindCouncil(services).draw();
    id('tasks-open').onclick();
    const detail = id('task-board').querySelector('details').querySelector('p');
    if (status === 'completed') assert.ok(detail.textContent.split(' · ').includes(label), detail.textContent);
    else assert.doesNotMatch(detail.textContent,/通过|判定|Passed|Failed|Missing decision/);
    id('task-board').close();
  }
});

test('the shared reader sees the recorded outcome without a task board or treating ordinary quotes as decisions', t => {
  const {id,thread,services}=surface(t);
  thread.role='reader';
  delete thread.council;
  const evidence='返回左侧，预期右侧';
  const text='<council>' + JSON.stringify({action:'fail',text:evidence}) + '</council>';
  const plain={id:'note',memberId:'b',role:'assistant',text,turnId:'pub',status:'completed'};
  const outcome={type:'response',stage:'review',status:'completed',action:'fail',text:evidence};
  thread.messages=[{...plain,id:'review',outcome},plain];
  bindRoom(services).render(thread);
  const [review,quoted]=id('messages').children;
  assert.equal(review.querySelector('strong').querySelector('span').textContent,'未通过');
  assert.equal(review.textContent.split(evidence).length,2);
  assert.doesNotMatch(review.textContent,/<council>/);
  assert.equal(quoted.querySelector('strong').querySelector('span').textContent,'v2.completed');
});

test('the task and resume dialog name the missing stage and returning owner, never substituting the hint for user input', async t => {
  const {id,thread,services,commands}=surface(t);
  thread.members[1].name='青竹';
  thread.council.tasks=[{id:'blocked',kind:'workflow',text:'核对实现',ownerType:'member',ownerId:'b',stage:'implement',
    status:'blocked',actions:['task.resume'],revision:4,branches:[],resumePlan:{stage:'implement',ownerId:'b'},
    history:[{type:'task.blocked',incompleteStage:'review',ownerId:'b',stage:'implement',text:'缺少有效证据'}]}];
  bindCouncil(services).draw();
  id('tasks-open').onclick();
  const board=id('task-board');
  const note=/评审.*未提交.*恢复.*青竹.*实现/;
  const card = board.descendants().find(row => row.dataset.task === 'blocked');
  const hint = card.children.find(row=>row.matches('.issue'));
  assert.match(hint?.textContent??'',note);
  await board.action('task.resume').onclick();
  const dialog=id('action-dialog');
  assert.match(dialog.textContent,note);
  assert.equal(dialog.named('text').value,'');
  await dialog.action('task.resume').onclick();
  assert.deepEqual(commands,[['task.resume',{threadId:'here',taskId:'blocked',revision:4,text:''}]]);
});

test('after takeover both task and confirmation show the projected restart instead of the prior stage', async t => {
  const {id,thread,services}=surface(t);
  thread.members[0].name='南星';
  thread.council.tasks=[{id:'mine',kind:'workflow',text:'重新评估',ownerType:'user',ownerId:'owner',stage:'implement',
    status:'active',actions:['task.resume'],revision:5,branches:[],resumePlan:{stage:'design',ownerId:'a'},
    history:[{type:'task.takeover',ownerType:'user',stage:'implement',text:'我来接管'}]}];
  bindCouncil(services).draw();
  id('tasks-open').onclick();
  const card=id('task-board').descendants().find(n=>n.dataset.task==='mine');
  assert.doesNotMatch(card.children[0].textContent,/实现/);
  assert.match(card.textContent,/恢复.*南星.*设计/);
  await card.action('task.resume').onclick();
  assert.match(id('action-dialog').textContent,/恢复.*南星.*设计/);
});

test('discussion excludes the lead and tool-only seats, approvals and takeover use server revisions', async t => {
  const { id, model, thread, services, commands } = surface(t);
  const council = bindCouncil(services);
  thread.council.tasks = [{ id: 'job', kind: 'task', text: 'work', ownerId: 'a', status: 'waiting', actions: ['task.signal'],
    history: [], branches: [], revision: 8, eventId: 'event' }];
  thread.council.approvals = [{ id: 'approval', taskId: 'job', status: 'pending', revision: 9, text: 'decision' }];
  model.inbox.items = [{ id: 'post', threadId: 'different', type: 'pending', taskId: 'job', takeoverRevision: 10, muted: false, read: false }];
  council.draw();
  assert.match(id('discuss').textContent, /三猫/);
  id('discuss').onclick();
  const discussion = id('discussion-dialog');
  discussion.named('leaderId').value = 'c';
  discussion.named('leaderId').onchange();
  discussion.named('text').value = '大家讨论下两种方案';
  await discussion.action('discussion.start').onclick();
  assert.deepEqual(commands[0], ['discussion.start', { threadId: 'here', leaderId: 'c', targets: ['a', 'b'], text: '大家讨论下两种方案' }]);
  id('tasks-open').onclick();
  const board = id('task-board');
  await board.action('task.signal').onclick();
  await id('action-dialog').action('task.signal').onclick();
  assert.deepEqual(commands[1], ['task.signal', { threadId: 'here', taskId: 'job', revision: 8, text: '', eventId: 'event' }]);
  await board.descendants().find(row => row.dataset.decision === 'modify').onclick();
  id('action-dialog').named('text').value = 'revised';
  await id('action-dialog').action('approval.decide').onclick();
  assert.deepEqual(commands[2], ['approval.decide', { threadId: 'here', approvalId: 'approval', revision: 9, text: 'revised', decision: 'modify' }]);
  board.close();
  id('inbox-open').onclick();
  for (const type of ['inbox.read', 'inbox.mute', 'task.takeover']) await id('inbox-dialog').action(type).onclick();
  assert.deepEqual(commands.slice(-3), [['inbox.read', { threadId: 'different', itemId: 'post' }],
    ['inbox.mute', { threadId: 'different', muted: true }], ['task.takeover', { threadId: 'different', taskId: 'job', revision: 10 }]]);
});

test('source selectors never include client text, UTF-16 positions account for textarea newline normalization', () => {
  const message = { id: 'id', text: 'a\r\n🐈b\r\ndone', role: 'assistant',
    blocks: [{ id: 'rich', title: 'JS', text: '<img>' }],
    events: [{ seq: 1, type: 'thinking', result: 'secret' }, { seq: 3, type: 'tool.result', result: 'ok' }] };
  const list = sources(message, true);
  assert.deepEqual(list.map(item => item.selector), [{ messageId: 'id', kind: 'message' },
    { messageId: 'id', kind: 'block', blockId: 'rich' }, { messageId: 'id', kind: 'cli', seq: 3 }]);
  assert.equal(sources(message, false).length, 2);
  assert.doesNotMatch(JSON.stringify(list), /secret/);
  const selector = excerptSelector(message, 2, 7);
  assert.equal(message.text.slice(selector.start, selector.end), '🐈b\r\nd');
  assert.throws(() => excerptSelector(message, 1, 1));
  assert.deepEqual(wrapLines('一二\n\n👨‍👩‍👧三', 1, () => 1), ['一', '二', '', '👨‍👩‍👧', '三']);
});

test('history and replay show assistant prose while explicit source selection retains the original offsets', async t=>{
  const { id, thread, services }=surface(t);
  const marker='<council>{"action":"question","targets":["b"],"text":"补充"}'+'</council>';
  const raw='已经核对。\r\n请问是否足够？'+marker;
  const assistant={id:'r',role:'assistant',turnId:'t',memberId:'a',status:'completed',text:raw};
  const user={id:'u',role:'user',turnId:'t',status:'delivered',text:'我的例子？'+marker};
  thread.messages=[user,assistant];
  services.api=async (_,{type})=>{assert.equal(type,'replay');return {messages:[assistant,user]};};
  bindHistory(services);
  id('history-open').onclick();
  const history=id('history-dialog');
  const [bubble,prompt]=history.querySelectorAll('.record-body');
  assert.equal(bubble.textContent,'已经核对。\r\n请问是否足够？');
  assert.equal(prompt.textContent,user.text);
  assert.equal(history.named('excerpt').value,raw);
  const cli=excerptSelector(assistant,6,13);
  assert.equal(raw.slice(cli.start,cli.end),'请问是否足够？');
  await history.action('archive.replay').onclick();
  const replay=id('replay-dialog');
  assert.match(replay.textContent,/请问是否足够/);
  assert.doesNotMatch(replay.textContent,/council|targets/);
  assert.equal(assistant.text,raw);
});

test('archive selection is server-produced and cannot forward a private source, stale previews close on removal', async t => {
  const { thread, id, services, calls } = surface(t);
  thread.messages = [{ id: 'secret', role: 'user', privateTo: 'b', text: 'private', status: 'delivered', canForward: false }];
  services.api = async (path, fields) => {
    calls.push([path, fields]);
    return { text: 'verified', items: fields.items };
  };
  const history = bindHistory(services);
  id('history-open').onclick();
  const box = id('history-dialog').named('source');
  box.checked = true;
  box.onchange();
  await id('history-dialog').action('archive.selection').onclick();
  assert.deepEqual(calls[0], ['archive', { threadId: 'here', type: 'selection', items: [{ kind: 'message', messageId: 'secret' }] }]);
  const preview = id('export-dialog');
  assert.match(preview.textContent, /verified/);
  assert.ok(!preview.action('message.forward'));
  thread.messages = [];
  history.refresh();
  assert.equal(preview.open, false);
  assert.doesNotMatch(id('history-dialog').textContent, /private/);
});

test('a revoked retry projection removes the action even when the message and turn never changed', t => {
  const { id, thread, services } = surface(t);
  const item = { id: 'response', memberId: 'a', turnId: 'turn', text: 'old', role: 'assistant', status: 'failed' };
  thread.messages = [item];
  thread.progress = [{ ...item, canRetry: true }];
  const room = bindRoom(services);
  room.render(thread);
  assert.match(id('messages').textContent, /v2.retry/);
  const sameMessage = id('messages').children[0];
  room.render({ ...thread, progress: [{ ...item, canRetry: false }] });
  assert.doesNotMatch(id('messages').textContent, /v2.retry/);
  assert.equal(id('messages').children[0], sameMessage);
});

test('a visible CLI excerpt needs explicit authorization, target choice and server-issued offsets before forwarding', async t => {
  const { id, thread, services, commands } = surface(t);
  thread.messages = [{ id: 'assistant', memberId: 'a', role: 'assistant', status: 'completed', text: 'A猫B', canForward: true }];
  services.api = async (path, data) => {
    assert.equal(path, 'archive');
    assert.deepEqual(data.items, [{ kind: 'cli', messageId: 'assistant', start: 1, end: 2 }]);
    return { text: '猫', digest: 'original-preview', items: [
      { ...data.items[0], title: 'selected', text: '猫', timestamp: 42, role: 'assistant' },
    ] };
  };
  services.command = async (type, body) => { commands.push([type, body]); return { targetThreadId: body.targetThreadId }; };
  services.select = async target => assert.equal(target, 'other');
  bindHistory(services);
  id('history-open').onclick();
  const dialog = id('history-dialog');
  const text = dialog.named('excerpt');
  Object.assign(text, { selectionStart: 1, selectionEnd: 2 });
  await dialog.action('archive.excerpt').onclick();
  await dialog.action('archive.selection').onclick();
  const output = id('export-dialog');
  const forward = output.action('message.forward');
  await forward.onclick();
  assert.equal(commands.length, 0);
  output.named('targetThreadId').value = 'other';
  output.named('targetThreadId').onchange();
  await forward.onclick();
  assert.equal(commands.length, 0);
  output.named('authorize').checked = true;
  await forward.onclick();
  assert.deepEqual(commands, [['message.forward', { threadId: 'here', targetThreadId: 'other', authorize: true, previewDigest: 'original-preview',
    items: [{ kind: 'cli', messageId: 'assistant', start: 1, end: 2 }] }]]);
});

test('when a queued message is delivered its open editor and queued row disappear together', async t => {
  const { thread, id, services } = surface(t);
  thread.queue.items = [{ id: 'moving', text: 'before', targets: ['b'], status: 'queued', canEdit: true }];
  drawLive(thread, services.command, services.showError);
  await id('live-actions').action('queue.edit').onclick();
  assert.ok(id('action-dialog').open);
  drawLive({ ...thread, queue: { revision: 3, items: [] } }, services.command, services.showError);
  assert.equal(id('action-dialog'), undefined);
  assert.equal(id('live-actions').hidden, true);
});

test('the cost on the initial card, in totals and in usage events agrees without changing the projection', t => {
  const { id, thread, services } = surface(t);
  const usage = Object.freeze({cost:0.014319599999999998, totalTokens:14});
  thread.messages=[{id:'r', role:'assistant', memberId:'a', text:'hello', status:'completed',
    usage, events:[{type:'usage',seq:1,usage}]}];
  bindRoom(services).render(thread);
  const feed = id('messages');
  const total = feed.querySelectorAll('dd').find(node=>node.dataset.measure==='cost');
  assert.equal(total.textContent, '0.0143196 USD');
  assert.equal(total.title, '0.014319599999999998 USD');
  assert.match(feed.querySelector('.usage').textContent, /费用 0\.0143196 USD/);
  assert.match(feed.querySelector('.trace-row').textContent, /费用 0\.0143196 USD/);
  assert.equal(usage.cost,0.014319599999999998);
});

test('a withdrawn future turn cannot label the visible steered reply as stopped after a refresh', t => {
  const { id, thread, services } = surface(t);
  const active = { id:'new', status:'completed', targets:[{memberId:'b', status:'completed'}] };
  const withdrawn = { id:'gone', status:'canceled', targets:[{memberId:'b', status:'canceled'}] };
  thread.turns = [active, withdrawn];
  thread.messages = [{ id:'steered', turnId:'new', role:'assistant', memberId:'b', text:'ok', status:'completed' }];
  const room = bindRoom(services);
  room.render(thread);
  assert.equal(id('progress').dataset.status, 'completed');
  assert.equal(id('progress').textContent, 'b · v2.completed');
  assert.equal(id('progress').dataset.turn, 'new');
  assert.equal(id('stop').hidden, true);
  // A genuinely interrupted reply must keep its visible partial and terminal state.
  thread.messages.push({ id:'partial', turnId:'later', role:'assistant', memberId:'a', text:'partial', status:'canceled' });
  thread.turns = [{ id:'later', status:'canceled', targets:[{memberId:'a',status:'canceled'}] },active,withdrawn];
  room.render(thread);
  assert.equal(id('progress').textContent, 'a · v2.canceled');
  assert.equal(id('progress').dataset.turn, 'later');
  assert.match(id('messages').textContent, /partial/);
  room.render({ ...thread, messages:[] });
  assert.equal(id('progress').textContent, '');
  assert.equal(id('progress').dataset.turn, '');
});

test('responsibility timeline shows actual dispatch recipients, never treating raw model choices as delivery', t => {
  const { id, thread, services } = surface(t);
  thread.members[1].name='白露';
  thread.members[2].name='青竹';
  const history = [
    {type:'response', ownerId:'a', stage:'lead', action:'ask', targets:['m2','m1'], text:'各给一条建议'},
    {type:'dispatch', sourceId:'source-1', ownerId:'a', stage:'discuss', targets:['c','b'], text:'发起讨论'},
    {type:'dispatch', sourceId:'source-2', ownerId:'a', stage:'answer', targets:['c'], text:'核对引文“→ m2”'},
    {type:'response', ownerId:'c', stage:'discuss', action:'question', targets:['unknown'], text:'本轮没有有效目标'},
  ];
  thread.council.tasks=[{id:'job',kind:'discussion',text:'讨论',ownerId:'a',status:'completed',actions:[],history,branches:[]}];
  bindCouncil(services).draw();
  id('tasks-open').onclick();
  const details = id('task-board').querySelector('details').textContent;
  assert.match(details, /→ 青竹、白露/);
  assert.match(details, /核对引文“→ m2”/);
  const recipients = id('task-board').querySelectorAll('.dispatch-targets');
  assert.deepEqual(recipients.map(n=>[n.dataset.sourceId,n.textContent]), [
    ['source-1','→ 青竹、白露'], ['source-2','→ 青竹'],
  ]);
  assert.doesNotMatch(details, /→ m2、m1|→ unknown/);
  assert.deepEqual(history[0].targets, ['m2','m1']);
});

test('ordinary replies keep streaming control tails out of the feed and live preview, with an inspectable original', t => {
  const { id, thread, services } = surface(t);
  const room = bindRoom(services);
  const marker = '<council>{"action":"ask","targets":["m1","m2"],"text":"核对"}</council>';
  const reply = { id: 'r', memberId: 'a', role: 'assistant', turnId: 'work', status: 'running' };
  for (const tail of ['<', '<co', '<council>', marker.slice(0, 43), marker]) {
    reply.text = '我已核对原题。\n' + tail;
    thread.messages = [reply];
    thread.progress = [reply];
    room.render(thread);
    drawLive(thread, services.command, services.showError);
    assert.match(id('messages').textContent, /我已核对原题/);
    assert.doesNotMatch(id('messages').textContent, /<|m1|未执行/);
    const preview = id('live-actions').querySelector('.job-description');
    assert.doesNotMatch(preview.textContent + preview.title, /<|m1/);
  }
  reply.status = 'completed';
  room.render(thread);
  const feed = id('messages');
  assert.doesNotMatch(feed.textContent, /<council>|m1/);
  assert.match(feed.textContent, /协作指令未执行/);
  const notice = feed.querySelector('details');
  notice.open = true;
  notice.ontoggle();
  assert.match(notice.textContent, /<council>/);
  assert.equal(reply.text, '我已核对原题。\n' + marker);
  document.documentElement.lang = 'en';
  bindRoom(services).render(thread);
  assert.match(feed.textContent, /Directive not executed/);
});

test('control filtering preserves user text, ordinary prose, fenced examples and only names actual recipients', t => {
  const { id, thread, services } = surface(t);
  const marker = '<council>{"action":"ask","targets":["m1","m2"],"text":"核对"}</council>';
  const reply = { id: 'r', memberId: 'a', role: 'assistant', turnId: 'work', status: 'running' };
  const room = bindRoom(services);
  for (const text of ['正文讨论 <council> 的含义。', '\x60\x60\x60xml\n' + marker, '\x60\x60\x60xml\n' + marker + '\n\x60\x60\x60', '> ' + marker]) {
    thread.messages = [{ ...reply, text }];
    room.render(thread);
    assert.match(id('messages').textContent, /<council>/);
  }
  thread.messages = [{ ...reply, role: 'user', text: marker }];
  room.render(thread);
  assert.match(id('messages').textContent, /<council>/);
  thread.members[1].name = '小雨';
  thread.members[2].name = '小雪';
  thread.messages = [{ ...reply, status: 'completed', text: '核对\n' + marker }];
  thread.council.tasks = [{ history: [
    { type:'response', responseId:'r', stage:'lead', action:'ask', text:'核对' },
    { type:'dispatch', sourceId:'r', targets:['c','b'] },
  ] }];
  room.render(thread);
  assert.match(id('messages').textContent, /小雪、小雨/);
  assert.doesNotMatch(id('messages').textContent, /m1|m2|未执行/);
});

test('mixed availability names the immediate and queued recipients without changing the send request', t => {
  const { id, thread, services } = surface(t);
  const room = bindRoom(services);
  thread.canStop = true;
  ['小雨','小星','小雪'].forEach((name, index) => { thread.members[index].name = name; });
  thread.progress = [{ memberId:'a', status:'running' }, { memberId:'c', status:'backoff' }, { memberId:'b', status:'completed' }];
  room.render(thread);
  const request = room.updateComposer();
  assert.deepEqual(request.targets, ['a','b','c']);
  assert.equal(request.relay, false);
  assert.match(id('route').textContent, /立即发送.*小星.*排队.*小雨.*小雪/);
  assert.notEqual(id('send').textContent, '排队发送');
  document.documentElement.lang = 'en';
  room.updateComposer();
  assert.match(id('route').textContent, /Send now.*小星.*Queue.*小雨.*小雪/);
  thread.progress.push({ memberId:'b', status:'running' });
  room.render(thread);
  assert.equal(id('send').textContent, 'Queue');
  assert.doesNotMatch(id('route').textContent, /Send now/);
  id('targets').querySelectorAll('input').slice(1).forEach(box => { box.checked = false; });
  room.updateComposer();
  assert.equal(id('send').textContent, 'Queue');
  assert.doesNotMatch(id('route').textContent, /Send now/);
});

test('a blank private selection survives an immediate reload and fails closed for an unavailable recipient', async t => {
  const { id, thread, services, store } = surface(t);
  const room = bindRoom(services);
  room.render(thread);
  const privacy = id('private-to');
  privacy.value = 'b';
  privacy.onchange();
  await room.composer.flush();
  const reloaded = bindRoom(services);
  reloaded.render(thread);
  assert.equal(privacy.value, 'b');
  assert.deepEqual(reloaded.updateComposer().targets, ['b']);
  assert.equal(store.has('draft:here'), false);
  reloaded.render({ ...thread, id:'elsewhere' });
  assert.equal(privacy.value, '');
  reloaded.render({ ...thread, members:thread.members.filter(m => m.id !== 'b') });
  id('text').value = '别群发';
  const route = reloaded.updateComposer();
  assert.equal(route.privateTo, 'b');
  assert.ok(id('send').disabled);
  assert.match(id('route').textContent, /私密收件人.*不可用/);
  privacy.value = '';
  privacy.onchange();
  await reloaded.composer.flush();
  bindRoom(services).render(thread);
  assert.equal(privacy.value, '');
});

test('a stored blank selection cannot redirect an existing public or private draft or a shared view', async t => {
  const { id, thread, services } = surface(t);
  const room = bindRoom(services);
  room.render(thread);
  const privacy = id('private-to');
  privacy.value = 'a';
  privacy.onchange();
  await room.composer.flush();
  const draft = { text:'原来草稿', targets:['b'], mode:'direct' };
  bindRoom(services).render({ ...thread, draft });
  assert.equal(privacy.value, '');
  assert.equal(id('text').value, draft.text);
  bindRoom(services).render({ ...thread, draft:{ ...draft, privateTo:'b' } });
  assert.equal(privacy.value, 'b');
  bindRoom(services).render({ ...thread, role:'reader' });
  assert.equal(privacy.value, '');
});

function recentDiscussion(thread) {
  const request = { provider:'client', carrier:'cli', accountId:'native', model:'model', effort:'high' };
  Object.assign(thread.members[0], request);
  const question = { id:'q', role:'user', status:'delivered', text:'原题是先做哪一件事' };
  const summary = { id:'s', role:'assistant', status:'completed', memberId:'a', text:'共识是先核对', request };
  thread.messages = [question, summary];
  const task = { kind:'discussion', status:'completed', leaderId:'a', stage:'summary', sourceId:'s', history:[
    { type:'dispatch', stage:'lead', sourceId:'q', targets:['a'] },
    { type:'dispatch', stage:'summary', sourceId:'branch', targets:['a'] },
    { type:'response', stage:'summary', responseId:'s' },
  ] };
  thread.council.tasks = [task];
  return { question, summary, task };
}

test('an inherited account model is matched against the live resolved binding, never an empty override',async t=>{
  const {id,services}=surface(t);
  let model='inherited';
  let effort='medium';
  const replies=['请大家建议\n<council>{"action":"ask","text":"给出建议","targets":["b"]}</council>','带水','汇总：带水'];
  const kernel=createKernel({dbPath:':memory:',resolveMember:(_,member)=>({...member,model,effort}),
    invoke:async()=>({text:replies.shift()})});
  t.after(()=>kernel.close());
  const command=(type,fields)=>kernel.command('owner',{type,requestId:crypto.randomUUID(),...fields});
  const members=['a','b'].map(id=>({id,name:'队员'+id,provider:'test',carrier:'cli',accountId:'native'}));
  const {threadId}=command('project.create',{name:'默认档位',members});
  const work=command('discussion.start',{threadId,leaderId:'a',targets:['b'],text:'周末去公园需要带什么'});
  await new Promise(resolve=>setImmediate(resolve));
  const current=()=>kernel.projection('owner',threadId).thread;
  const original=current();
  assert.equal(original.council.tasks[0].status,'completed');
  assert.equal(original.members[0].model,null);
  assert.equal(original.messages.at(-1).request.model,model);
  const check=async expected=>{
    const ui=bindRoom(services);
    ui.render(current());
    const selector=id('private-to');
    selector.value='a';
    selector.onchange();
    assert.deepEqual(ui.updateComposer().references,expected);
    selector.value='';
    selector.onchange();
    await ui.composer.flush();
  };
  const pair=[work.messageId,original.messages.at(-1).id];
  await check(pair);
  model='different';
  await check([]);
  model='inherited';
  effort='low';
  await check([]);
  effort='medium';
  await check(pair);
  assert.equal(kernel.projection('owner',threadId,true).thread.followUpBinding,undefined);
});

test('a new private follow-up to the latest public discussion leader offers removable quotes and persists them in the draft', async t => {
  const { id, thread, services, calls, commands } = surface(t);
  recentDiscussion(thread);
  const room = bindRoom(services);
  room.render(thread);
  const privacy = id('private-to');
  assert.equal(id('sources').childElementCount, 0);
  privacy.value = 'a';
  privacy.onchange();
  assert.deepEqual(room.updateComposer().references, ['q','s']);
  assert.match(id('sources').textContent, /原题.*共识/);
  assert.match(id('route').textContent, /引用.*移除/);
  id('sources').querySelector('button').onclick();
  assert.deepEqual(room.updateComposer().references, ['s']);
  id('text').value = '为什么';
  id('text').oninput();
  await room.composer.saveBeforeSwitch();
  const draft = calls.at(-1)[1];
  assert.deepEqual(draft.references, ['s']);
  assert.deepEqual(draft.followUpReferences, ['s']);
  const next = bindRoom(services);
  next.render({ ...thread, draft });
  assert.deepEqual(next.updateComposer().references, ['s']);
  privacy.value = 'b';
  privacy.onchange();
  assert.deepEqual(next.updateComposer().references, []);
  assert.equal(id('sources').childElementCount, 0);
  await next.composer.flush();
  const send = bindRoom(services);
  send.render({ ...thread, draft });
  id('compose').onsubmit({ preventDefault() {} });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(commands[0][1].privateTo, 'a');
  assert.deepEqual(commands[0][1].references, ['s']);
  assert.equal(commands[0][1].followUpReferences, undefined);
  assert.equal(commands[0][1].followUpFrom, 's');
});

test('explicit quotes take precedence over suggested follow-up sources, which clear on a switch to public', async t => {
  const { id, thread, services } = surface(t);
  const { question } = recentDiscussion(thread);
  const room = bindRoom(services);
  room.render(thread);
  const privacy = id('private-to');
  const choose = value => { privacy.value = value; privacy.onchange(); };
  choose('a');
  assert.deepEqual(room.updateComposer().references, ['q','s']);
  choose('');
  assert.deepEqual(room.updateComposer().references, []);
  choose('a');
  room.composer.from(question, false);
  assert.deepEqual(room.updateComposer().references, ['q','s']);
  choose('b');
  assert.deepEqual(room.updateComposer().references, ['q']);
  await room.composer.flush();
});

test('private follow-up never adds unrelated, stale, edited, private or mismatched sources, and respects existing input', async t => {
  const { id, thread, services } = surface(t);
  const room = bindRoom(services);
  const privacy = id('private-to');
  const draft = { targets:['a'], mode:'direct', text:'' };
  for (const customize of [
    (_, row) => { row.messages.pop(); },
    (_, row) => { row.messages.shift(); },
    (_, row) => { row.messages.push({ id:'later', role:'user', text:'别的事' }); },
    ({ task }) => { task.status = 'running'; },
    ({ task }) => { task.kind = 'workflow'; },
    ({ task }) => { task.stage = 'lead'; },
    ({ task }) => { task.leaderId = 'c'; },
    ({ question }) => { question.editedAt = 1; },
    ({ summary }) => { summary.editedAt = 1; },
    ({ question }) => { question.privateTo = 'a'; },
    ({ summary }) => { summary.privateTo = 'a'; },
    ({ summary }) => { summary.request = undefined; },
    ...['accountId','provider','carrier','model','effort'].map(field => ({ summary }) => { summary.request[field] = 'changed'; }),
    (_, row) => { row.draft = { ...draft, text:'有输入' }; },
    (_, row) => { row.draft = { ...draft, attachments:[{ name:'a.txt' }] }; },
    (_, row) => { row.draft = { ...draft, replyTo:'q' }; },
    (_, row) => { row.draft = { ...draft, references:['q'] }; },
  ]) {
    const row = { ...thread, id:crypto.randomUUID() };
    customize(recentDiscussion(row), row);
    room.render(row);
    privacy.value = 'a';
    privacy.onchange();
    assert.deepEqual(room.updateComposer().references, row.draft?.references ?? [], String(customize));
    await room.composer.flush();
  }
});

test('navigation only masks assistant protocol previews, preserving user and legacy excerpts verbatim', t => {
  const { id, model, services } = surface(t);
  const before = globalThis.pvBlocks;
  t.after(() => { if (before) globalThis.pvBlocks = before; else delete globalThis.pvBlocks; });
  globalThis.pvBlocks = () => '<button></button>';
  const create = document.createElement;
  document.createElement = tag => tag === 'template' ? { content:{ firstElementChild:create('button') } } : create(tag);
  const preview = '预览\n<council>{"action":"ask","targets":["m1"';
  model.projects[0].name = '项目';
  model.projects[0].threads = ['assistant','user',undefined].map((role, index) => ({
    id:'chat-' + index, name:'对话', previewRole:role, role:'owner', preview,
  }));
  drawNavigation(model, () => {}, services.t);
  const [assistant, user, old] = id('projects').querySelectorAll('button').filter(node => node.dataset.thread);
  assert.match(assistant.textContent, /预览/);
  assert.doesNotMatch(assistant.textContent + assistant.title, /<council>|m1/);
  for (const node of [user, old]) {
    assert.ok(node.textContent.includes(preview));
    assert.ok(node.title.includes(preview));
  }
  Object.assign(model.projects[0].threads[0],{preview:'比较条件 x<c',previewStatus:'completed'});
  drawNavigation(model, () => {}, services.t);
  assert.match(id('projects').querySelectorAll('button').find(n=>n.dataset.thread).textContent,/x<c/);
});

test('multiline and interrupted control tails stay out of the feed while the original and ordinary code survive', t => {
  const { id, thread, services } = surface(t);
  const room = bindRoom(services);
  for (const [status, tail] of [
    ['running','<council>\n{\n "action":"ask",\n "targets":["m1"'],
    ['completed','<council>\n{"action":"ask","targets":["m1"]}\n</council>'],
    ['interrupted','<counci'],
  ]) {
    const text = '根据证据作答。\n' + tail;
    thread.messages = [{ id:'r', role:'assistant', memberId:'b', status, text }];
    room.render(thread);
    assert.match(id('messages').textContent, /根据证据作答/);
    assert.doesNotMatch(id('messages').textContent, /<coun|m1/);
    assert.equal(thread.messages[0].text, text);
  }
});

test('a changed projected recipient or edited source cannot reuse an automatic discussion quote', async t => {
  const { id, thread, services } = surface(t);
  const { question } = recentDiscussion(thread);
  const room = bindRoom(services);
  room.render(thread);
  id('private-to').value = 'a';
  id('private-to').onchange();
  id('text').value = '下一步呢';
  room.updateComposer();
  assert.equal(id('send').disabled, false);
  const members = thread.members.map(member => ({ ...member, accountId:'other' }));
  room.render({ ...thread, members });
  assert.equal(id('send').disabled, true);
  question.editedAt = 2;
  room.render(thread);
  assert.equal(id('send').disabled, true);
  await room.composer.flush();
});

test('an expanded model trace never opens a newly inserted directive original after streaming', t => {
  const { id, thread, services } = surface(t);
  const room = bindRoom(services);
  const reply = { id:'r', role:'assistant', memberId:'a', request:{ provider:'client' },
    text:'答复。\n<council>{"action":"ask","targets":["m1"]}</council>', status:'running' };
  thread.messages = [reply];
  room.render(thread);
  id('messages').querySelector('.trace').open = true;
  reply.status = 'completed';
  room.render(thread);
  const [original, trace] = id('messages').querySelectorAll('details');
  assert.equal(original.open, false);
  assert.equal(trace.open, true);
});

test('copying a readable response excludes the protocol even with the raw record expanded', async t=>{
  const {id,thread,services}=surface(t);
  const room=bindRoom(services);
  const from=Object.getOwnPropertyDescriptor(navigator,'clipboard');
  const written=[];
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:text=>written.push(text)}});
  t.after(()=>{if(from)Object.defineProperty(navigator,'clipboard',from);else delete navigator.clipboard;});
  t.mock.method(globalThis,'setTimeout',()=>0);
  const marker='<council>{"action":"ask","targets":["m1"],"text":"核验"}~';
  const reply={id:'r',role:'assistant',memberId:'a',text:'方案。\n'+marker,status:'completed'};
  thread.messages=[reply];
  room.render(thread);
  const feed=id('messages');
  const raw=feed.querySelector('details');
  raw.open=true;
  raw.ontoggle();
  await feed.querySelector('.copy').onclick();
  reply.text=marker.slice(0,-1)+'</council>';
  thread.council.tasks=[{history:[{type:'response',responseId:reply.id,action:'ask',stage:'lead',text:'核验'}]}];
  room.render(thread);
  await feed.querySelector('.copy').onclick();
  thread.messages=[{id:'u',role:'user',text:marker,status:'delivered'}];
  room.render(thread);
  await feed.querySelector('.copy').onclick();
  thread.messages=[{...reply,id:'joined',text:joinedQuestion+joinedTail}];
  room.render(thread);
  await feed.querySelector('.copy').onclick();
  assert.deepEqual(written,['方案。','核验',marker,joinedQuestion]);
});

test('native model pairs show a readable title and still submit the exact native value after edits', async t=>{
  surface(t);
  const { modelField }=await import('../src/web/controls.js');
  const original='["Example","Test 1"]';
  const changes=[];
  const f=modelField({model:original},()=>{},v=>changes.push(v));
  const input=f.wrap.named('model');
  assert.equal(input.value,'Example / Test 1');
  assert.equal(input.title,original);
  assert.equal(f.value().model,original);
  input.onfocus();
  assert.equal(input.value,original);
  input.value='["New","Test 2"]';
  input.oninput();
  input.onblur();
  assert.equal(input.value,'New / Test 2');
  assert.equal(f.value().model,'["New","Test 2"]');
  assert.equal(changes.at(-1).model,'["New","Test 2"]');
  input.onfocus();
  input.value='vendor / manual';
  input.oninput();
  input.onblur();
  assert.equal(f.value().model,input.value);
  assert.equal(f.value().model,'vendor / manual');
});

test('approval receipt displays the acting user without printing the complete identifier', t=>{
  const {id,thread,model,services}=surface(t);
  const actor='0123456789abcdef'.repeat(4);
  model.userId=actor;
  thread.council.approvals=[{id:'card',text:'测试审批',status:'approved',
    receipt:{userId:actor,decision:'approve',text:'按原方案',at:Date.now()}}];
  bindCouncil(services).draw();
  id('tasks-open').onclick();
  const row=id('task-board').querySelector('.approval-card');
  assert.ok(!row.textContent.includes(actor));
  assert.match(row.textContent,/我.*按原方案/);
  assert.ok(row.querySelectorAll('p').some(p=>p.title===actor));
  assert.equal(thread.council.approvals[0].receipt.userId,actor);
});

for (const stale of [false, true]) test('manual question quote survives a private draft reload and recipient change, newer message=' + stale, async t => {
  const { id, thread, services, calls } = surface(t);
  const { question } = recentDiscussion(thread);
  const room = bindRoom(services);
  room.render(thread);
  room.composer.from(question, false);
  const privacy = id('private-to');
  privacy.value = 'a';
  privacy.onchange();
  id('text').value = '我自己引用的问题';
  id('text').oninput();
  await room.composer.saveBeforeSwitch();
  const draft = calls.at(-1)[1];
  assert.deepEqual(draft.references, ['q']);
  assert.equal(draft.followUpReferences, undefined);
  if (stale) thread.messages.push({ id:'later', role:'user', text:'另一件事', status:'delivered' });
  const reloaded = bindRoom(services);
  reloaded.render({ ...thread, draft });
  assert.equal(id('send').disabled, false);
  privacy.value = 'b';
  privacy.onchange();
  assert.deepEqual(reloaded.updateComposer().references, ['q']);
  await reloaded.composer.saveBeforeSwitch();
  assert.deepEqual(calls.at(-1)[1].references, ['q']);
});

test('a reopened mixed draft removes only the automatic subset when changing private recipients', async t => {
  const { id, thread, services, calls } = surface(t);
  const { question } = recentDiscussion(thread);
  const other = { id:'other', role:'user', status:'delivered', text:'另一个来源' };
  thread.messages.unshift(other);
  const room = bindRoom(services);
  const privacy = id('private-to');
  room.render(thread);
  privacy.value = 'a';
  privacy.onchange();
  room.composer.from(other, false);
  assert.deepEqual(room.updateComposer().references, ['q','s','other']);
  assert.equal(room.updateComposer().followUpReferences, undefined);
  id('text').value = '一起看';
  id('text').oninput();
  assert.equal(id('send').disabled, false);
  await room.composer.saveBeforeSwitch();
  const draft = calls.at(-1)[1];
  assert.deepEqual(draft.followUpReferences, ['q','s']);
  room.render({ ...thread, id:'away', messages:[] });
  room.render({ ...thread, draft });
  room.composer.from(question, false);
  await room.composer.saveBeforeSwitch();
  const promoted = calls.at(-1)[1];
  assert.deepEqual(promoted.references, ['q','s','other']);
  assert.deepEqual(promoted.followUpReferences, ['s']);
  const reloaded = bindRoom(services);
  reloaded.render({ ...thread, draft:promoted });
  privacy.value = 'b';
  privacy.onchange();
  assert.deepEqual(reloaded.updateComposer().references, ['q','other']);
  assert.equal(id('send').disabled, false);
  await reloaded.composer.saveBeforeSwitch();
  assert.equal(calls.at(-1)[1].followUpReferences, undefined);
});

test('the SQLite draft projection persists only automatic IDs selected in the same private draft', t => {
  const kernel = createKernel({ dbPath:':memory:' });
  t.after(() => kernel.close());
  const command = (type, fields) => kernel.command('owner', { type, requestId:crypto.randomUUID(), ...fields });
  const { threadId } = command('project.create', { name:'草稿', members:[
    { id:'a', name:'小雨', provider:'test', carrier:'cli', accountId:'native' },
  ] });
  const note = text => command('note.save', { threadId, text }).messageId;
  const auto = note('自动来源');
  const manual = note('手动来源');
  const fields = { threadId, privateTo:'a', targets:['a'], mode:'direct', text:'追问', references:[auto, manual] };
  const read = () => kernel.snapshot('owner', threadId).draft;
  command('draft.save', { ...fields, followUpReferences:[auto] });
  assert.deepEqual(read().followUpReferences, [auto]);
  assert.deepEqual(read().references, [auto, manual]);
  assert.throws(() => command('draft.save', { ...fields, followUpReferences:['unknown'] }), { status:400 });
  assert.throws(() => command('draft.save', { ...fields, privateTo:undefined, followUpReferences:[auto] }), { status:400 });
  command('draft.save', fields);
  assert.equal(read().followUpReferences, undefined);
  assert.deepEqual(read().references, [auto, manual]);
});

test('explicitly replying to an automatic source keeps the reply after reopening the draft and switching to public', async t => {
  const { id, thread, services, calls } = surface(t);
  const { question } = recentDiscussion(thread);
  const room = bindRoom(services);
  room.render(thread);
  const privacy = id('private-to');
  privacy.value = 'a';
  privacy.onchange();
  room.composer.from(question, true);
  await room.composer.saveBeforeSwitch();
  const draft = calls.at(-1)[1];
  assert.equal(draft.replyTo, 'q');
  assert.deepEqual(draft.references, ['s']);
  assert.deepEqual(draft.followUpReferences, ['s']);
  const reopened = bindRoom(services);
  reopened.render({ ...thread, draft });
  privacy.value = '';
  privacy.onchange();
  const request = reopened.updateComposer();
  assert.equal(request.replyTo, 'q');
  assert.deepEqual(request.references, []);
  await reopened.composer.saveBeforeSwitch();
  assert.equal(calls.at(-1)[1].followUpReferences, undefined);
});

for (const [model, effort, carrier] of [['model', 'high', 'cli'], [null, null, 'cli'], ['model', 'high', 'auto']]) {
  test('same-page account changes invalidate inherited follow-up quotes until restored, ' + carrier + ' model=' + model, async t => {
    const { id, thread, services, commands } = surface(t);
    const { summary } = recentDiscussion(thread);
    Object.assign(summary.request, { model, effort, carrier });
    Object.assign(thread.members[0], { model:null, effort:null, carrier });
    thread.followUpBinding = { memberId:'a', summaryId:'s', model, effort };
    const initial = structuredClone(thread);
    const room = bindRoom(services);
    const paint = (nextModel, nextEffort) => {
      const account = { carrier:'cli', accountId:'native', model:nextModel || '', effort:nextEffort || '' };
      room.render(withDefaults(thread, [{ id:'client', ...account, accounts:[account] }]));
    };
    paint(model, effort);
    id('private-to').value = 'a';
    id('private-to').onchange();
    id('text').value = '继续讨论';
    id('text').oninput();
    await room.composer.flush();
    assert.deepEqual(room.updateComposer().references, ['q','s']);
    assert.equal(id('send').disabled, false);
    for (const [nextModel, nextEffort] of [['changed', effort], [model, 'low'], ...(model ? [[null, effort],[model, null]] : [])]) {
      paint(nextModel, nextEffort);
      assert.equal(id('send').disabled, true);
      id('compose').onsubmit({ preventDefault() {} });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(commands, []);
      assert.deepEqual(thread, initial);
      paint(model, effort);
      assert.equal(id('send').disabled, false);
    }
    assert.equal(room.updateComposer().followUpFrom, 's');
    assert.deepEqual(thread, initial);
  });
}

test('account changes neither override explicit member settings nor restrict manual quotes', async t => {
  const { id, thread, services } = surface(t);
  const { question } = recentDiscussion(thread);
  thread.followUpBinding = { memberId:'a', summaryId:'s', model:'model', effort:'high' };
  const room = bindRoom(services);
  const provider = { id:'client', carrier:'cli', accountId:'native', model:'account-default', effort:'low' };
  room.render(withDefaults(thread, [provider]));
  id('private-to').value = 'a';
  id('private-to').onchange();
  id('text').value = '追问';
  id('text').oninput();
  room.render(withDefaults(thread, [{ ...provider, model:'other', effort:'medium' }]));
  assert.equal(id('send').disabled, false);
  assert.deepEqual(room.updateComposer().references, ['q','s']);
  assert.equal(room.updateComposer().followUpFrom, 's');
  id('sources').querySelectorAll('button')[1].onclick();
  assert.equal(room.updateComposer().followUpFrom, 's');
  room.composer.from(question, false);
  const members = thread.members.map(m => m.id === 'a' ? { ...m, model:null, effort:null } : m);
  room.render(withDefaults({ ...thread, members }, [provider]));
  assert.equal(id('send').disabled, false);
  assert.deepEqual(room.updateComposer().references, ['q']);
  assert.equal(Object.hasOwn(room.updateComposer(), 'followUpFrom'), false);
  await room.composer.flush();
});

test('a locally matching account cannot replace a conflicting server binding for the summary', async t => {
  const { id, thread, services } = surface(t);
  recentDiscussion(thread);
  const room = bindRoom(services);
  const provider = { id:'client', carrier:'cli', accountId:'native', model:'model', effort:'high' };
  const binding = { memberId:'a', summaryId:'s', model:'model', effort:'high' };
  for (const mismatch of [{ model:'different' }, { effort:'low' }, { memberId:'b' }, { summaryId:'older' }]) {
    room.render(withDefaults({ ...thread, followUpBinding:{ ...binding, ...mismatch } }, [provider]));
    id('private-to').value = 'a';
    id('private-to').onchange();
    assert.deepEqual(room.updateComposer().references, []);
    id('private-to').value = '';
    id('private-to').onchange();
  }
  await room.composer.flush();
});

test('a per-member model override still checks inherited effort on the matching non-selected account', async t => {
  const { id, thread, services } = surface(t);
  recentDiscussion(thread);
  thread.members[0].effort = null;
  thread.followUpBinding = { memberId:'a', summaryId:'s', model:'model', effort:'high' };
  const room = bindRoom(services);
  const paint = effort => {
    const selected = { accountId:'other', carrier:'cli', model:'different', effort:'low' };
    const account = { accountId:'native', carrier:'cli', model:'account-model', effort };
    room.render(withDefaults(thread, [{ id:'client', ...selected, accounts:[selected, account] }]));
  };
  paint('high');
  id('private-to').value = 'a';
  id('private-to').onchange();
  id('text').value = '接着说';
  id('text').oninput();
  assert.equal(room.updateComposer().followUpFrom, 's');
  assert.equal(id('send').disabled, false);
  paint('medium');
  assert.equal(id('send').disabled, true);
  paint('high');
  assert.equal(id('send').disabled, false);
  assert.equal(room.updateComposer().followUpFrom, 's');
  await room.composer.flush();
});

const joinedQuestion = '你会用哪一条证据来核对？';
const joinedTail = '<council>{"action":"question","targets":["b"],"text":"具体追问"}</council>';

test('every streamed and stopped prefix keeps the entire sentence and no attached council suffix', () => {
  for (const body of [joinedQuestion, 'How will you check?', '请对照原文。', '第一步\n请核对！',
    '是否会超支', '## 考虑预算', '### **Budget review**']) {
    const full = body + joinedTail;
    for (let i = 0; i <= full.length; i++) {
      const text = full.slice(0, i);
      const expected = body.slice(0, i);
      assert.equal(replyText(text, true), expected, 'stream ' + text);
      if (i === full.length) assert.equal(replyText(text), expected, 'complete ' + text);
      if (text) assert.equal(quoteText({ role:'assistant', status:'canceled', text }), expected);
      assert.equal(quoteText({ role:'user', text }), text);
    }
  }
});

test('a streamed inline question stays readable through cancel and reload without claiming a dispatch', t => {
  const { id, thread, services } = surface(t);
  const room = bindRoom(services);
  const reply = { id:'answer', turnId:'turn', role:'assistant', memberId:'a', status:'running' };
  const feed = id('messages');
  for (let i = 1; i <= joinedTail.length; i++) {
    const text = joinedQuestion + joinedTail.slice(0, i);
    thread.messages = [{ ...reply, text }];
    thread.progress = [{ ...reply, text }];
    room.render(thread);
    drawLive(thread, services.command, services.showError);
    assert.equal(feed.querySelector('p').textContent, joinedQuestion);
    assert.doesNotMatch(feed.textContent, /<|具体追问|未执行|→/);
    const preview = id('live-actions').querySelector('.job-description');
    assert.doesNotMatch(preview.title + preview.textContent, /<|具体追问/);
  }
  for (const [status, tail] of [['canceled','<co'], ['interrupted',joinedTail.slice(0,-4)], ['completed',joinedTail]]) {
    const text = joinedQuestion + tail;
    thread.messages = [{ ...reply, status, text }];
    thread.progress = [];
    for (const [lang, title] of [['zh-CN','协作指令未执行 · 查看原文'], ['en','Directive not executed · Inspect original']]) {
      document.documentElement.lang = lang;
      bindRoom(services).render(thread);
      assert.equal(feed.querySelector('p').textContent, joinedQuestion);
      assert.doesNotMatch(feed.textContent, /<|具体追问|v2.completed|→/);
      const notice = feed.querySelector('.directive-source');
      assert.equal(notice.querySelector('summary').textContent, title);
      notice.open = true;
      notice.ontoggle();
      assert.equal(notice.querySelector('pre').textContent, text);
      notice.open = false;
      notice.ontoggle();
      assert.equal(thread.messages[0].text, text);
    }
  }
});

test('both collapsed and expanded quotations show readable assistant text, retaining a link to the original', async t => {
  const { id, thread, services } = surface(t);
  const text = joinedQuestion + joinedTail;
  const reply = { id:'a1', memberId:'a', role:'assistant', status:'completed', text };
  const user = { id:'u', role:'user', status:'delivered', text };
  const quote = { id:'u2', role:'user', status:'delivered', text:'核对一下', replyTo:'a1', references:['u'] };
  thread.messages = [reply, user, quote];
  const room = bindRoom(services);
  room.render(thread);
  const [original, input, quoted] = id('messages').children;
  const [answer, literal] = quoted.querySelectorAll('.source');
  assert.equal(input.querySelector('p').textContent, text);
  assert.equal(answer.querySelector('summary').textContent, '回复 ' + joinedQuestion);
  assert.equal(answer.querySelector('blockquote').textContent, joinedQuestion);
  assert.equal(literal.querySelector('blockquote').textContent, text);
  assert.equal(literal.querySelector('summary').textContent, '引用 ' + text.slice(0, 70));
  answer.querySelector('button').onclick();
  assert.equal(document.activeElement, original);
  room.composer.from(reply, false);
  assert.equal(id('sources').querySelector('button').textContent, '引用 ' + joinedQuestion + ' ×');
  await room.composer.flush();
});

test('ordinary explanations, quotations, code, unrelated tags and nonterminal text stay literal', () => {
  const full = joinedQuestion + joinedTail;
  for (const text of [
    '标签 <council> 表示示例，不能直接执行。', '这是 <council>', '2 < 3，a > b',
    '例如：' + joinedTail, 'The tag is ' + joinedTail, '对照' + joinedTail + '然后继续。',
    joinedQuestion + '<tool>{"name":"check"}</tool>', joinedQuestion + '<council-example>示例</council-example>',
    joinedQuestion + '<council>只是一个标签</council>', full + ' 这是示例。',
    '> ' + full, '  > > ' + full, '    ' + full, '\t' + full,
    '“' + full + '”', '"' + full + '"', '示例 \x60' + full + '\x60', '\x60\x60\x60xml\n' + full + '\n\x60\x60\x60',
  ]) {
    assert.equal(replyText(text), text);
    assert.equal(replyText(text, true), text);
  }
  for (const prefix of ['> ', '他引用了“', 'Example: "', "Example: '", '示例 \x60', '~~~json\n', '\x60\x60\x60xml\n']) {
    for (let i = 1; i <= joinedTail.length; i++) {
      const text = prefix + joinedQuestion + joinedTail.slice(0, i);
      assert.equal(replyText(text, true), text);
    }
  }
});

test('a quoted example in earlier prose remains intact as a fresh question suffix streams in', () => {
  const prose = '先看示例 \x60' + joinedTail + '\x60。\n' + joinedQuestion;
  for (let i = 0; i <= joinedTail.length; i++) {
    const text = prose + joinedTail.slice(0, i);
    assert.equal(replyText(text, true), prose);
    assert.equal(quoteText({ role:'assistant', status:'interrupted', text }), prose);
  }
});

test('a complete unrelated JSON example is literal even at a sentence boundary', () => {
  for (const data of [{}, { topic:'examples' }, { action:42 }, { action:' ' }]) {
    const sample = joinedQuestion + '<council>' + JSON.stringify(data) + '</council>';
    assert.equal(replyText(sample), sample);
    assert.equal(replyText(sample, true), sample);
  }
  for (const text of ['代码。<c', '标签？<council>', 'x<c', '标签<council>']) {
    assert.equal(replyText(text), text);
    assert.equal(quoteText({ role:'assistant', status:'completed', text }), text);
  }
});

test('an attached directive after a heading or an unpunctuated sentence leaves only its readable prose', t => {
  const { id, thread, services } = surface(t);
  for (const [prefix, tag, expected] of [['是否会超支','p','是否会超支'], ['## **预算复核**','h4','预算复核']]) {
    const text = prefix + joinedTail;
    thread.messages = [{ id:'reply', role:'assistant', memberId:'a', status:'completed', text }];
    bindRoom(services).render(thread);
    const feed = id('messages');
    assert.equal(feed.querySelector(tag).textContent, expected);
    assert.match(feed.textContent, /协作指令未执行 · 查看原文/);
    assert.doesNotMatch(feed.textContent, /<council>|具体追问|→/);
  }
});

test('the shared presentation rule is a single static asset and never grants access to the kernel directory', async () => {
  const {serveWeb}=await import('../src/host/web.mjs');
  let body, mime;
  const res={writeHead(status,headers){assert.equal(status,200);mime=headers['Content-Type'];},end(bytes){body=bytes;}};
  assert.equal(serveWeb('/kernel/assistant-prose.js',res),true);
  assert.match(mime,/^text\/javascript/);
  assert.deepEqual(body,readFileSync(new URL('../src/kernel/assistant-prose.js',import.meta.url)));
  for(const path of ['/kernel/index.mjs','/kernel/council-protocol.mjs','/kernel/../kernel/assistant-prose.js'])assert.equal(serveWeb(path,res),false);
});
