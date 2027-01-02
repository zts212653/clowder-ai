// SPDX-License-Identifier: MIT
// Local-only peer for the actual ArkTS Session. No requests leave the page.
const el = id => document.getElementById(id);
const demoIDs = new Set(['claude', 'codex', 'pi', 'kimi', 'deepseek', 'opencode', 'gemini', 'qwen']);
const names = Object.fromEntries(CATALOG.map(x => [x.id, x.name]));
const ok = value => ({ status: 'ok', body: JSON.stringify(value) });
const seed = { id: 'pi', op: 'chat', seq: 1, topic: 1, state: 'replied', text: '猫咖QA-1234',
  reply: '【离线模拟 · pi】收到 9 个字符，UTF-8 共 13 字节。SHA-256 前 12 位 2031f11ae46a。' };
let session, view, topic, locked, selected, drafts, records, pending, restored;
const fields = ['member', 'message', 'send', 'new', 'restore'];
const active = () => selected[topic] || 'pi';
const draftKey = () => topic + '-' + active();
const keyForDemo = () => crypto.getRandomValues(new Uint8Array(21))
  .reduce((s, n) => s + n.toString(16).padStart(2, '0'), '') + 'A';
const digest = async text => {
  if (!crypto.subtle) return '当前浏览器不支持摘要';
  const bytes = new TextEncoder().encode(text);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash.slice(0, 6), b => b.toString(16).padStart(2, '0')).join('');
};
function snapshot() {
  const states = CATALOG.map(({ id }) => ({
    id, state: records.some(row => row.id === id) ? 'replied' : demoIDs.has(id) ? 'found' : 'absent'
  }));
  const messages = pending ? [...records, { ...pending, state: 'busy', reply: '' }] : records;
  return { v: 3, restored, seq: messages.length, phase: pending ? 'busy' : 'idle', members: states, messages };
}
const localPeer = {
  cancel() {},
  async send(route, _identity, _bearer, turn) {
    if (route === '/pair') return ok({ v: 1, session: keyForDemo() });
    if (route === '/turn') {
      if (pending || !turn || turn.seq !== records.length + 1) return { status: 'conflict', body: '' };
      pending = { ...turn };
      return ok(snapshot());
    }
    if (route !== '/desk') throw Error('offline');
    if (pending) {
      const req = pending;
      const history = records.filter(r => r.topic === req.topic && r.id === req.id).slice(-3);
      const text = req.text;
      let reply = '【离线模拟 · ' + req.id + '】收到 ' + [...text].length + ' 个字符，UTF-8 共 ' +
        byteCount(text) + ' 字节。SHA-256 前 12 位 ' + await digest(text) + '。';
      if (history.length) reply += ' 背景 ' + history.length + ' 轮，上一条摘要 ' +
        await digest(history.at(-1).text) + '。';
      if (req !== pending) throw Error('reset');
      records.push({ ...req, state: 'replied', reply });
      pending = undefined;
    }
    return ok(snapshot());
  }
};
function element(tag, cls, text) {
  const e = document.createElement(tag);
  e.className = cls;
  e.textContent = text;
  return e;
}
function switchTopic(n) {
  if (locked) return;
  topic = n;
  render();
}
function validDraft() {
  const text = el('message').value;
  const size = draftBytes(text);
  const error = draftError(text);
  const full = view.seq >= TURN_LIMIT;
  el('send').disabled = locked || full || !!error;
  el('hint').textContent = full ? '已用满 12 次，可重置示例' :
    locked ? '等待模拟回复…' : (text && error ? error : size + ' / 1024 字节 · Ctrl + Enter');
}
function render() {
  const n = Math.max(1, topicCount(view), topic, ...Object.keys(selected).map(Number));
  el('topics').replaceChildren();
  for (let i = 1; i <= n; i++) {
    const first = view.messages.find(m => m.topic === i);
    const draft = Object.keys(drafts).some(k => k.startsWith(i + '-') && drafts[k]);
    const b = element('button', '', '话题 ' + i + (draft ? ' · 草稿' : ''));
    b.append(element('small', '', first ? first.text : '尚未发送'));
    b.id = 'topic-' + i;
    b.disabled = locked;
    b.setAttribute('aria-pressed', String(i === topic));
    b.onclick = () => switchTopic(i);
    el('topics').append(b);
  }
  const list = el('topics'), current = el('topic-' + topic);
  if (list.scrollWidth > list.clientWidth) list.scrollLeft = current.offsetLeft - list.offsetLeft;
  el('member').value = active();
  el('message').value = drafts[draftKey()] || '';
  el('current').textContent = '话题 ' + topic;
  el('count').textContent = view.seq + ' / 12 次';
  el('history').replaceChildren();
  for (const m of view.messages.filter(m => m.topic === topic)) {
    const item = element('div', 'item', '');
    const answer = element('div', 'answer', m.reply || '正在传递测试文字…');
    if (m.state === 'replied') answer.id = 'answer-' + m.seq;
    item.append(element('div', 'prompt', m.text), element('div', 'by', names[m.id] + '   ·   #' + m.seq), answer);
    el('history').append(item);
  }
  if (!el('history').children.length) {
    const blank = element('div', 'blank', '');
    blank.append(element('b', '', '新话题，从第一句开始'), '向 ' + names[active()] + ' 发一条测试消息');
    el('history').append(blank);
  }
  el('history').scrollTop = el('history').scrollHeight;
  fields.forEach(k => { el(k).disabled = locked; });
  el('new').disabled = locked || view.seq >= TURN_LIMIT || topicCount(view) >= TOPIC_LIMIT ||
    topic > topicCount(view);
  el('restore').disabled = locked;
  el('reset').disabled = locked;
  el('status').textContent = restored ? '已恢复 ' + restored + ' 条' : '仅保留在此页';
  validDraft();
}
async function boot(resume) {
  if (session) session.leave();
  const saved = resume ? JSON.stringify(records) : '';
  records = resume ? JSON.parse(saved) : [{ ...seed }];
  restored = resume ? records.length : 0;
  pending = undefined;
  topic = records.at(-1).topic;
  drafts = {};
  selected = {};
  for (const row of records) selected[row.topic] = row.id;
  locked = true;
  session = new Session(localPeer, () => Date.now(), state => {
    if (state.mode === 'desk') {
      view = state.fleet;
      locked = !!state.busy || view.phase === 'busy';
      if (!locked && state.warning) {
        el('status').textContent = '输入未通过校验，请更换测试文字';
        fields.forEach(k => { el(k).disabled = false; });
        el('reset').disabled = false;
        validDraft();
      } else render();
    } else if (state.warning) {
      el('status').textContent = '本页会话已结束，请重置示例';
      fields.forEach(k => { el(k).disabled = true; });
      el('reset').disabled = false;
    }
  });
  session.prepare({ ticket: keyForDemo(), ca: 'local-test', pin: keyForDemo() });
  if (!resume) {
    // Open an empty desk first. Seed the sample via the exact POST and GET snapshots.
    records = [];
    await session.connect();
    topic = 1;
    await session.turn('pi', 'chat', seed.text, 1);
    await session.run('/desk');
  } else await session.connect();
}
for (const spec of CATALOG.filter(x => demoIDs.has(x.id))) {
  el('member').add(new Option(spec.name, spec.id));
}
el('member').onchange = () => { selected[topic] = el('member').value; render(); };
el('new').onclick = () => {
  const n = topicCount(view) + 1;
  selected[n] ||= active();
  switchTopic(n);
  el('message').focus();
};
el('message').oninput = () => { drafts[draftKey()] = el('message').value; validDraft(); };
el('send').onclick = async () => {
  if (el('send').disabled) return;
  const key = draftKey(), text = el('message').value;
  await session.turn(active(), 'chat', text, topic);
  if (pending) {
    delete drafts[key];
    render();
  }
};
el('message').onkeydown = e => {
  if (e.ctrlKey && e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    el('send').click();
  }
};
el('restore').onclick = () => boot(true);
el('reset').onclick = () => boot(false);
boot(false);
