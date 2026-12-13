import assert from 'node:assert/strict';
import test from 'node:test';
import { bindRoom } from '../src/web/room.js';

const room = id => ({ id, role: 'owner', name: id, members: [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }],
  turns: [], messages: [], artifacts: [] });

// Isolate the room projection from networking and the PDL engine.
function shell(storage = new Map(), command = async () => {}) {
  class Element {
    children = [];
    dataset = {};
    constructor(tag) { this.tag = tag; }
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    set textContent(value) { this.replaceChildren(value); }
    get textContent() { return this.children.map(child => child?.textContent ?? child).join(''); }
    querySelectorAll(tag) {
      return this.children.flatMap(child => child instanceof Element ?
        [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)] : []);
    }
    querySelector(tag) { return this.querySelectorAll(tag)[0]; }
    focus() {}
  }
  const nodes = {};
  const document = { getElementById: id => nodes[id] ??= new Element(id), createElement: tag => new Element(tag) };
  const localStorage = { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
  const handlers = bindRoom({
    document, storage: localStorage, command,
    welcome: () => new Element('p'), showError: error => assert.ifError(error),
    t: k => ({ 'v2.retry': '仅重试', 'v2.openWork': '打开作品' })[k] || k,
  });
  handlers.setCommands([{ name: '命令', triggers: ['/all'] }]);
  return { ...handlers, nodes, checks: () => nodes.targets.querySelectorAll('input') };
}

test('recipient selection and group mode survive reload, team switches, no selection and command override', () => {
  const storage = new Map();
  const a = shell(storage);
  a.render(room('first'));
  a.nodes.mode.value = 'group';
  a.nodes.mode.onchange({ type: 'change' });
  a.checks()[1].checked = false;
  a.nodes.targets.onchange({ type: 'change' });
  a.nodes.text.value = '/all';
  assert.equal(a.updateComposer().relay, true);
  assert.equal(a.updateComposer().targets.length, 2);
  const b = shell(storage);
  b.render(room('first'));
  assert.deepEqual(b.checks().map(input => input.checked), [true, false]);
  b.render(room('second'));
  assert.equal(b.updateComposer().relay, true);
  b.checks().forEach(input => { input.checked = false; });
  b.nodes.targets.onchange({ type: 'change' });
  b.render(room('first'));
  assert.deepEqual(b.checks().map(input => input.checked), [true, false]);
  b.checks()[1].checked = true;
  b.nodes.targets.onchange({ type: 'change' });
  assert.equal(b.updateComposer().relay, false);
  b.render(room('second'));
  b.nodes.text.value = '你好';
  assert.equal(b.updateComposer().targets.length, 0);
  assert.ok(b.nodes.send.disabled);
  const restart = shell(storage);
  restart.render(room('second'));
  assert.equal(restart.updateComposer().targets.length, 0);
  restart.render(room('first'));
  assert.equal(restart.updateComposer().relay, false);
});

test('assistant styling uses text nodes and preserves raw messages, literal HTML and user input', () => {
  const { nodes, render } = shell();
  const text = '结论 **通过**，`x<y` <script>alert(1)</script>';
  const answer = Object.freeze({ id: 'r', role: 'assistant', memberId: 'a', status: 'completed', text });
  render({ ...room('first'), messages: [{ role: 'user', text }, answer] });
  const [user, assistant] = nodes.messages.children;
  assert.equal(user.querySelector('p').textContent, text);
  assert.equal(assistant.querySelector('p').textContent, '结论 通过，x<y <script>alert(1)</script>');
  assert.equal(assistant.querySelector('b').textContent, '通过');
  assert.equal(assistant.querySelector('code').textContent, 'x<y');
  assert.equal(assistant.querySelector('script'), undefined);
  assert.equal(answer.text, text);
});

test('streaming HTML is collapsed while stop, partial replies, retry and completed works remain reachable', () => {
  const { nodes, render } = shell();
  const team = room('one');
  const answer = { id: 'r', turnId: 't', role: 'assistant', memberId: 'a', status: 'running' };
  team.messages.push(answer);
  team.turns.push({ id: 't', retryOf: null, status: 'running', targets: [answer] });
  for (const source of ['开始\n```html\n<h1>作品', '<!DOCTYPE html><html><title>正在生成']) {
    answer.text = source;
    render(team);
    const details = nodes.messages.querySelector('details');
    assert.ok(details && !details.open);
    assert.equal(details.querySelector('p').textContent, source);
    assert.equal(nodes.stop.hidden, false);
  }
  answer.text = '尚未完成的回复';
  answer.status = team.turns[0].status = 'canceled';
  render(team);
  assert.equal(nodes.messages.querySelector('p').textContent, answer.text);
  assert.match(nodes.messages.querySelector('button').textContent, /重试/);
  answer.status = team.turns[0].status = 'completed';
  answer.text = '<html><title>作品</title></html>';
  team.artifacts.push({ id: 'art', messageId: answer.id, title: '作品' });
  render(team);
  assert.match(nodes.messages.querySelector('button').textContent, /打开作品/);
  assert.equal(nodes.messages.querySelector('details').querySelector('p').textContent, answer.text);
});

test('draft and recipient choices belong to one thread, including reloads and same-name projects', () => {
  const storage = new Map();
  const first = shell(storage);
  const threads = [room('one'), room('two')].map(row => ({ ...row, name: 'same' }));
  first.render(threads[0]);
  first.nodes.text.value = 'first draft';
  first.nodes.text.oninput();
  first.render(threads[1]);
  assert.equal(first.nodes.text.value, '');
  first.nodes.text.value = 'second draft';
  first.nodes.text.oninput();
  const restart = shell(storage);
  restart.render(threads[0]);
  assert.equal(restart.nodes.text.value, 'first draft');
  restart.render(threads[1]);
  assert.equal(restart.nodes.text.value, 'second draft');
  restart.clear();
  assert.equal(restart.nodes.text.value, '');
});

test('MCP-only seats never receive messages. Note-only rooms submit an empty audience', () => {
  const calls = [];
  const x = shell(new Map(), async (...args) => { calls.push(args); });
  x.render({ ...room('offline'), members: [{ id: 'm', carrier: 'mcp' }] });
  x.nodes.text.value = 'note';
  x.nodes.text.oninput();
  assert.equal(x.checks().length, 0);
  assert.equal(x.nodes.send.disabled, false);
  assert.equal(x.nodes.send.textContent, 'v2.saveNote');
  x.nodes.compose.onsubmit({ preventDefault() {} });
  assert.deepEqual(calls, [['message.send', { threadId: 'offline', text: 'note', targets: [], relay: false }]]);
});

test('a revoked projection clears the previous conversation, targets, work list and draft from the DOM', () => {
  const x = shell();
  x.render({ ...room('sensitive'), messages: [{ id: 'a', role: 'user', text: 'private' }],
    artifacts: [{ id: 'work', title: 'secret' }] });
  x.nodes.text.value = 'private draft';
  x.clear();
  for (const id of ['targets', 'messages', 'works', 'team-title', 'progress']) {
    assert.equal(x.nodes[id].children.length, 0);
  }
  assert.equal(x.nodes.text.value, '');
});
