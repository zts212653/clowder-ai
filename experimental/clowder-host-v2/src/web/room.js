// Rendering never dispatches work. A committed projection replaces this view.
export function bindRoom({ document, storage, t, command, showError, openArtifact, welcome }) {
  const byId = id => document.getElementById(id);
  const messages = byId('messages');
  const text = byId('text');
  const mode = byId('mode');
  let room;
  let writing = false;
  let triggers = [];
  const members = () => room.members.filter(member => member.carrier !== 'mcp');
  const memberName = id => room.members.find(member => member.id === id)?.name || id;

  function label(tag, value) {
    const element = document.createElement(tag);
    element.textContent = value;
    return element;
  }

  function button(title, action) {
    const el = label('button', title);
    el.type = 'button';
    el.onclick = action;
    return el;
  }

  function checkbox(id, name, enabled) {
    const row = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.value = id;
    input.disabled = !enabled;
    input.checked = enabled;
    row.append(input, name);
    return row;
  }

  function setCommands(panels) {
    triggers = [...new Set(panels.flatMap(item => item.triggers || []))];
    byId('commands').replaceChildren(...triggers.map(value => button(value, () => {
      text.value = value;
      text.focus();
      text.oninput();
    })));
    if (room) updateComposer();
  }

  function updateComposer(event) {
    if (!room) return;
    const busy = room.turns.some(turn => ['queued', 'running'].includes(turn.status));
    const words = text.value.trim().split(/\s+/);
    const triggered = triggers.some(value => words.includes(value));
    const selected = [...byId('targets').querySelectorAll('input')].flatMap(check => {
      check.disabled = triggered;
      return check.checked ? [check.value] : [];
    });
    if (event?.type === 'change' && !triggered) storage.setItem('route:' + room.id, [mode.value, ...selected].join(','));
    const targets = members().filter(item => selected.includes(item.id));
    if (triggered) targets.push(...members().filter(item => !selected.includes(item.id)));
    const relay = targets.length > 1 && (triggered || mode.value === 'relay');
    const notes = !members().length;
    mode.hidden = triggered || targets.length < 2;
    byId('commands').hidden = notes;
    byId('route').textContent = notes ? t('v2.notes') : !targets.length ? t('v2.selectTarget') :
      t('v2.' + (triggered ? 'all' : targets.length === 1 ? 'single' : relay ? 'pass' : 'each')) +
      ' · ' + targets.map(item => item.name).join(relay ? ' → ' : ', ');
    text.placeholder = notes ? t('v2.noteHint') : t('v2.message');
    byId('send').textContent = t(notes ? 'v2.saveNote' : 'common.send');
    byId('send').disabled = writing || !text.value.trim() || (!targets.length && !notes);
    byId('send').hidden = busy;
    byId('stop').hidden = !busy;
    byId('stop').disabled = writing;
    return { text: text.value.trim(), targets: targets.map(item => item.id), relay };
  }

  function render(item) {
    const changed = room?.id !== item.id;
    const update = changed || JSON.stringify(room.members) !== JSON.stringify(item.members);
    room = item;
    byId('team-title').textContent = item.name;
    if (changed) text.value = storage.getItem('draft:' + item.id) || '';
    if (update) {
      const [savedMode, ...targets] = storage.getItem('route:' + item.id)?.split(',') ?? [];
      mode.value = savedMode === 'group' ? 'group' : 'relay';
      byId('targets').replaceChildren(...members().map(member => {
        const row = checkbox(member.id, member.name, true);
        row.querySelector('input').checked = !savedMode || targets.includes(member.id);
        return row;
      }));
    }
    const bottom = changed || messages.scrollHeight - messages.scrollTop - messages.clientHeight < 90;
    const turns = room.turns;
    const busy = turns.some(turn => ['queued', 'running'].includes(turn.status));
    const feed = room.messages.map(message => {
      const entry = document.createElement('article');
      entry.className = message.role;
      entry.dataset.status = message.status;
      entry.dataset.member = message.memberId || '';
      entry.dataset.turn = message.turnId;
      const user = message.role === 'user';
      const title = label('strong', user ? t(room.role === 'reader' ? 'v2.readBy' : 'common.you') : memberName(message.memberId));
      if (!user) title.append(label('span', t('v2.' + message.status)));
      entry.append(title);
      const works = room.artifacts.filter(artifact => artifact.messageId === message.id);
      const generating = !user && message.status === 'running' &&
        /^[ \t]*(?:`{3,}html?\b|<!doctype\s+html\b|<html\b)/im.test(message.text);
      if (works.length || generating) {
        const source = document.createElement('details');
        source.append(label('summary', generating ? t('v2.generating') : t('v2.source')), label('p', message.text));
        entry.append(...works.map(work => button(t('v2.openWork') + ' · ' + work.title, () => openArtifact(room.id, work))), source);
      } else if (message.text) {
        const body = document.createElement('p');
        if (user) body.textContent = message.text;
        else message.text.split(/(\*\*[^*\r\n]+\*\*|`[^`\r\n]+`)/g).forEach((part, index) => {
          if (index % 2 === 0) body.append(part);
          else body.append(part.startsWith('**') ? label('b', part.slice(2, -2)) : label('code', part.slice(1, -1)));
        });
        entry.append(body);
      }
      if (['failed', 'timed_out', 'interrupted', 'canceled'].includes(message.status)) {
        const note = label('div', message.error || t('v2.' + message.status));
        note.className = 'issue';
        if (room.role === 'owner' && !turns.some(turn => turn.retryOf === message.turnId && turn.targets[0]?.memberId === message.memberId)) {
          const retry = button(t('v2.retry') + ' ' + memberName(message.memberId), () =>
            submit('turn.retry', { turnId: message.turnId, memberId: message.memberId }));
          retry.disabled = busy;
          note.append(retry);
        }
        entry.append(note);
      }
      return entry;
    });
    const queued = turns.filter(turn => turn.status === 'queued' && !room.messages.some(message => message.turnId === turn.id));
    feed.push(...queued.map(turn => label('p', t('v2.queued') + ' · ' + turn.text)));
    if (!feed.length) feed.push(welcome(members().length > 0));
    messages.replaceChildren(...feed);
    if (bottom) messages.scrollTop = messages.scrollHeight;
    const progress = byId('progress');
    const last = turns.at(-1);
    progress.dataset.status = last?.status || '';
    progress.textContent = last ? last.targets.map(target =>
      memberName(target.memberId) + ' · ' + t('v2.' + target.status)).join('　') : '';
    const works = byId('works');
    works.hidden = !item.artifacts.length;
    works.replaceChildren(Object.assign(label('option', t('common.works') + ' (' + item.artifacts.length + ')'), { value: '' }),
      ...item.artifacts.map(work => Object.assign(label('option', work.title), { value: work.id })));
    updateComposer();
  }

  byId('works').onchange = event => {
    const item = room.artifacts.find(work => work.id === event.target.value);
    if (item) openArtifact(room.id, item);
    event.target.value = '';
  };

  async function submit(type, body) {
    if (writing || !room) return;
    writing = true;
    showError();
    updateComposer();
    const threadId = room.id;
    await command(type, { threadId, ...body }).then(() => {
      if (type !== 'message.send') return;
      const key = 'draft:' + threadId;
      if (storage.getItem(key)?.trim() === body.text) storage.removeItem(key);
      if (threadId === room?.id && text.value.trim() === body.text) {
        text.value = '';
        text.focus();
        messages.scrollTop = messages.scrollHeight;
      }
    }, showError);
    writing = false;
    updateComposer();
  }

  byId('compose').onsubmit = event => {
    event.preventDefault();
    if (!byId('send').disabled && !byId('send').hidden) submit('message.send', updateComposer());
  };
  text.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      byId('compose').requestSubmit();
    }
  };
  text.oninput = () => {
    if (room) storage.setItem('draft:' + room.id, text.value);
    updateComposer();
  };
  mode.onchange = byId('targets').onchange = updateComposer;
  byId('stop').onclick = () => submit('turn.stop', {});
  function clear() {
    room = null;
    text.value = '';
    for (const id of ['messages', 'targets', 'team-title', 'progress', 'works', 'route']) byId(id).replaceChildren();
  }
  return { render, clear, setCommands, updateComposer };
}
