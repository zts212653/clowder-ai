import assert from 'node:assert/strict';
import test from 'node:test';
import { accountsFor, choices, chooseProfile, seat, swapChoice, withDefaults } from '../src/web/setup.js';
import { displayModel, identity, quotaSummary, words } from '../src/web/controls.js';
import { visibleThreads, projectTag, readingPosition } from '../src/web/navigation.js';
import { activityText, renderMarkdown, usageSummary } from '../src/web/message-info.js';
import { mentionKey, insertText } from '../src/web/composer.js';
import { requestFields } from '../src/web/popover-panel.js';

const providers = ['one', 'two', 'three'].map((id, index) => ({
  id, name: index === 2 ? 'Third' : 'Duplicate', carrier: 'cli', accountId: 'primary', available: true,
  model: id + '-default', effort: 'high', accounts: [
    { carrier: 'cli', accountId: 'primary', model: id + '-native', effort: 'normal', available: true },
    { carrier: 'acp', accountId: 'other', model: id + '-other', effort: 'low', available: true },
  ],
}));

test('opening choices survive client reordering and a new candidate without retargeting a nickname', () => {
  const before = choices(providers);
  before[0].name = 'Tango';
  before[0].effort = 'low';
  before[1].checked = false;
  before[1].model = 'mine';
  swapChoice(before, 0, 1);
  const candidates = [providers[2], providers[1], { id: 'four', name: 'Duplicate' }, providers[0]];
  const after = choices(candidates, before);
  assert.deepEqual(after.map(row => row.provider), ['two', 'one', 'three', 'four']);
  assert.deepEqual(after.map(row => row.checked), [true, false, true, true]);
  assert.deepEqual(seat(providers[1], after[0]), {
    id: 'two', provider: 'two', name: 'Tango', carrier: 'cli', accountId: 'primary', kind: 'Duplicate',
    model: 'mine', effort: undefined,
  });
  assert.equal(after[1].effort, 'low');
  assert.throws(() => choices([providers[0], providers[0]]), /ID/);
});

test('selected account defaults and per-thread overrides remain scoped to the exact account and carrier', () => {
  const client = providers[0];
  const [primary, other] = accountsFor(client);
  assert.equal(primary.model, 'one-default');
  assert.equal(primary.effort, 'high');
  assert.equal(other.model, 'one-other');
  assert.equal(other.effort, 'low');
  assert.equal(chooseProfile(client, { accountId: 'other', carrier: 'acp' }).accountId, 'other');
  const row = { provider: 'one', carrier: 'cli', accountId: 'primary', name: 'Echo', kind: '猫' };
  const thread = {
    role: 'owner', members: [row, { ...row, effort: 'low' }, { ...row, accountId: 'unknown' }], roster: [row],
  };
  const data = withDefaults(thread, providers);
  assert.equal(identity(data.members[0]), '猫 · Echo · one-default · high');
  assert.equal(data.members[1].effort, 'low');
  assert.equal(data.roster[0].effort, 'high');
  assert.equal(data.members[2].model, undefined);
  assert.equal(row.effort, undefined);
  assert.equal(withDefaults({ ...thread, role: 'reader' }, providers).members[0].model, undefined);
});

test('duplicate project labels remain distinct and navigation filters never mutate the ledger projection', () => {
  const p = [{ id: 'abc1111', name: 'Same' }, { id: 'abc2222', name: 'Same' }];
  assert.equal(projectTag(p[0], p), 'Same (1/2) · abc111');
  assert.equal(projectTag(p[1], p.toReversed()), 'Same (2/2) · abc222');
  const rows = Object.freeze([
    { id: 'a', updatedAt: 4, group: 'Study', archived: true },
    { id: 'b', updatedAt: 9, tags: ['review'], following: true, unread: 3 },
    { id: 'c', updatedAt: 1, name: 'Notes', pinned: true },
  ]);
  const ids = (mode, key = '', current) => visibleThreads(rows, mode, key, current).map(row => row.id);
  assert.deepEqual(ids('all'), ['c', 'b']);
  assert.deepEqual(ids('archive', 'study'), ['a']);
  assert.deepEqual(ids('all', 'review'), ['b']);
  assert.deepEqual(ids('following'), ['b']);
  assert.deepEqual(ids('unread'), ['b']);
  assert.deepEqual(ids('all', 'study', 'a'), ['a']);
  assert.deepEqual(words('red, blue，red, , blue'), ['red', 'blue']);
});

test('mention picker disambiguates equal names while preserving a unique multiword name', () => {
  const members = [
    { id: 'a', name: 'Echo', aliases: ['Play'] }, { id: 'b', name: 'echo', aliases: ['play'] },
    { id: 'c', name: 'Long Name' }, { id: 'd', name: 'all', aliases: ['D'] },
  ];
  assert.deepEqual(members.map(member => mentionKey(member, members)), ['a', 'b', 'Long Name', 'D']);
});

test('declared trigger bindings send only declared fields and insert at the selection without dispatch', () => {
  const row = { id: 'i', text: 'Hello', extra: 'hidden' };
  const list = requestFields({ query: { q: 'state.q', page: 'state.page' }, body: {} }, row, 'local', { q: 'a&b', page: 2 });
  assert.equal(list.query.toString(), 'q=a%26b&page=2');
  assert.deepEqual(list.body, {});
  const edit = requestFields({ query: {}, body: { id: '@id', text: '@text' } }, row, 'draft', {});
  assert.deepEqual(edit.body, { id: 'i', text: 'Hello' });
  const save = requestFields({ query: {}, body: { text: 'host:composer.text' } }, {}, 'draft', {});
  assert.deepEqual(save.body, { text: 'draft' });
  const text = {
    value: 'Hi friend!', maxLength: 12, selectionStart: 3, selectionEnd: 9, calls: [],
    setRangeText(value, start, end) { this.value = this.value.slice(0, start) + value + this.value.slice(end); },
    focus() {}, oninput() { this.calls.push('input'); }, requestSubmit() { throw Error('unexpected dispatch'); },
  };
  insertText(text, 'there');
  assert.equal(text.value, 'Hi there!');
  assert.deepEqual(text.calls, ['input']);
  assert.throws(() => insertText(text, 'too long a phrase'));
  assert.throws(() => insertText(text, null));
});

test('displayed cost includes reported zeroes and never synthesizes missing usage or echoes extra fields', () => {
  assert.equal(usageSummary({}), '');
  const text = usageSummary({ totalTokens: 10, cost: 0, contextTokens: 7, internal: 'must not appear' });
  assert.match(text, /10/);
  assert.match(text, /费用 0/);
  assert.match(text, /上下文 7/);
  assert.doesNotMatch(text, /must not appear/);
});

test('running and blocked labels use only public events, never private thinking text or a stale tool', () => {
  const pending = { status: 'running', events: [{ type: 'thinking', result: 'private' }] };
  assert.equal(activityText(pending), '正在推理');
  pending.events.push({ type: 'tool.start', name: 'read' });
  assert.equal(activityText(pending), 'read · 工具调用中');
  pending.events.push({ type: 'blocked', result: 'internal' });
  assert.equal(activityText(pending), '等待处理');
  pending.events.push({ type: 'delta' });
  assert.equal(activityText(pending), '');
  assert.equal(activityText({ status: 'canceled', events: [{ type: 'tool.start' }] }), '');
  assert.equal(activityText({ status: 'failed', events: [{ type: 'quota', result: '额度不足' }] }), '额度不足');
});

test('member labels and message footer only prettify a JSON pair of strings without mutating other model identifiers', () => {
  const selected = { name:'Echo', kind:'Echo', model:'["provider","model"]', effort:'medium' };
  assert.equal(identity(selected), 'Echo · provider / model · medium');
  assert.equal(selected.model, '["provider","model"]');
  assert.equal(displayModel('["provider","model"]'), 'provider / model');
  assert.equal(displayModel('  ["group","engine/variant"]'), 'group / engine/variant');
  for (const id of ['plain', '[unclosed', '["one"]', '["namespace",1]', '["one","two","three"]', 'null', '{"a":"b"}', null]) {
    assert.equal(displayModel(id), id);
  }
});

test('context windows, costs and quotas report actual values including zero without exposing account metadata', () => {
  assert.equal(usageSummary({ contextTokens: 27, contextLimit: 90, cost: 0.004 }), '上下文 27 · 上下文上限 90 · 费用 0.004 USD');
  assert.equal(quotaSummary({ remaining: 0, limit: 40, accountSecret: 'private' }), '额度 · 剩余 0 · 上限 40');
  assert.equal(quotaSummary({ result: '额度不足', private: 'internal' }), '额度 · 额度不足');
  assert.equal(quotaSummary(undefined), '客户端未上报额度');
});

test('Markdown rendering handles open fences, headings and lists without activating raw HTML or formatting fenced text', () => {
  const node = (tag, text) => ({
    tag, text, children: [], dataset: {},
    append(...items) { this.children.push(...items); },
  });
  const root = node('article');
  const fence = '\x60'.repeat(3);
  const code = '<img src=x onerror=boom()>\nconst example = "**literal**";';
  renderMarkdown(root, '## Title\n- **one**\n- two\n\n' + fence + 'js\n' + code, node);
  assert.deepEqual(root.children.map(item => item.tag), ['h4', 'ul', 'pre']);
  assert.equal(root.children[1].children.length, 2);
  assert.equal(root.children[1].children[0].children[1].tag, 'b');
  assert.equal(root.children[2].dataset.language, 'js');
  assert.equal(root.children[2].children[0].text, code);
  assert.equal(root.children[2].children[0].children.length, 0);
});

test('initially hidden chat restores reading offset after layout and does not snap back on a stream update', () => {
  const feed = { clientHeight: 0, scrollTop: 0, addEventListener() {} };
  const prior = globalThis.document;
  globalThis.document = { getElementById: () => feed, addEventListener() {} };
  const view = {
    projects: [{ id: 'p', threads: [{ id: 'a', position: 725, role: 'owner' }] }],
    thread: { id: 'a', projectId: 'p' },
  };
  const position = readingPosition(() => assert.fail('unexpected command'), assert.fail);
  try {
    position.restore(view);
    assert.equal(feed.scrollTop, 0);
    feed.clientHeight = 300;
    position.restore(view);
    assert.equal(feed.scrollTop, 725);
    feed.scrollTop = 129;
    position.restore(view);
    assert.equal(feed.scrollTop, 129);
  } finally {
    position.restore({ thread: null });
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
  }
});

test('scrolling back saves the current offset but only the bottom marks pending replies read', () => {
  const feed = { clientHeight: 240, scrollHeight: 1040, scrollTop: 0, addEventListener() {} };
  const prior = globalThis.document;
  const online = Object.getOwnPropertyDescriptor(navigator, 'onLine');
  globalThis.document = { getElementById: () => feed, addEventListener() {} };
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
  const row = { id: 't', role: 'owner', position: 0, unread: 2 };
  const view = { projects: [{ id: 'p', threads: [row] }], thread: { id: 't', projectId: 'p' } };
  const writes = [];
  const position = readingPosition(async (path, data) => {
    writes.push([path, data.type, data.position, data.markRead]);
  }, assert.fail);
  try {
    position.restore(view);
    feed.scrollTop = 225.4;
    position.record();
    row.position = 225;
    position.restore(view);
    position.record();
    assert.deepEqual(writes, [['commands', 'thread.read', 225, false]]);
    feed.scrollTop = 800;
    position.record();
    assert.deepEqual(writes[1], ['commands', 'thread.read', 800, true]);
  } finally {
    position.restore({ thread: null });
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
    if (online) Object.defineProperty(navigator, 'onLine', online);
    else delete navigator.onLine;
  }
});

test('cost summary trims floating point artifacts without dropping small or zero amounts', () => {
  const source = Object.freeze({cost:0.014319599999999998});
  assert.equal(usageSummary(source), '费用 0.0143196 USD');
  assert.equal(usageSummary({cost:0.000000014}), '费用 1.4e-8 USD');
  assert.equal(usageSummary({cost:0}), '费用 0 USD');
  assert.equal(source.cost, 0.014319599999999998);
});
