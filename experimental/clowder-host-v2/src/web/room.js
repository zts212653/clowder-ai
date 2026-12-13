import { decisionLabel, stageLabel } from './council.js';
import { bindComposer, privateRoute } from './composer.js';
import { messageInfo, renderMarkdown, replyText } from './message-info.js';
import { identity, options, tr } from './controls.js';

// Rendering never dispatches work. A committed projection replaces this view.
export function bindRoom({ document, storage, t, command, showError, openArtifact, welcome, api, history }) {
  const byId = id => document.getElementById(id);
  const messages = byId('messages');
  const text = byId('text');
  const mode = byId('mode');
  const privacy = byId('private-to');
  const busyNow = () => room.canStop ?? room.turns.some(turn => ['queued', 'running'].includes(turn.status));
  let room;
  let writing = false;
  let triggers = [];
  const members = () => room.members.filter(member => member.carrier !== 'mcp');
  const memberName = id => room.members.find(member => member.id === id)?.name ||
    room.roster?.find(member => member.id === id)?.name || id;
  const composer = api && bindComposer({ api, storage, view: () => room, members, showError, update: updateComposer });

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
    const busy = busyNow();
    const privateTo = privacy.value;
    const urgent = byId('urgent');
    const words = text.value.trim().split(/\s+/);
    const notes = !privateTo && (!members().length || mode.value === 'note');
    const triggered = !privateTo && !notes && triggers.some(value => words.includes(value));
    const selected = [...byId('targets').querySelectorAll('input')].flatMap(check => {
      check.disabled = !!privateTo || triggered || notes;
      return check.checked ? [check.value] : [];
    });
    if (event?.type === 'change' && !triggered) storage.setItem('route:' + room.id, [mode.value, ...selected].join(','));
    let targets = members().filter(item => selected.includes(item.id));
    if (triggered) targets.push(...members().filter(item => !selected.includes(item.id)));
    if (notes) targets = [];
    if (privateTo) targets = members().filter(member => member.id === privateTo);
    byId('targets').hidden = notes || !!privateTo;
    byId('discuss').hidden = !!privateTo || members().length < 2;
    byId('composer-tools').hidden = !!privateTo;
    byId('urgent-label').hidden = notes;
    privacy.hidden = !privateTo && !members().length;
    privacy.dataset.private = String(!!privateTo);
    const request = {
      text: text.value.trim(), targets: targets.map(item => item.id),
      relay: targets.length > 1 && (triggered || mode.value === 'relay'),
      ...privateRoute(privateTo), ...(!notes && urgent.checked && { priority: 'urgent' }),
    };
    const { preview, previewError } = composer?.route(request, !notes && room.role === 'owner') || {};
    if (preview) targets = preview.targets.map(id => members().find(item => item.id === id)).filter(Boolean);
    const relay = preview?.relay ?? request.relay;
    composer?.selected(targets.map(item => item.id));
    mode.hidden = !!privateTo || triggered || !members().length;
    byId('commands').hidden = notes || !!privateTo;
    const unavailable = composer?.invalidSource();
    const missingRecipient = privateTo && !members().some(m => m.id === privateTo);
    const privateMismatch = privateTo && (missingRecipient || targets.length !== 1 || targets[0].id !== privateTo);
    const waiting = busy && !relay && targets.length > 1 ? targets.filter(member => room.progress?.some(row =>
      row.memberId === member.id && ['running', 'backoff'].includes(row.status))) : [];
    const mixed = waiting.length > 0 && waiting.length < targets.length;
    const names = list => list.map(item => item.name).join(tr('、', ', '));
    byId('route').textContent = missingRecipient ? tr('私密收件人已不可用，请重新选择', 'Private recipient unavailable. Choose another recipient.') :
      previewError ? previewError.message :
      unavailable && composer.hasFollowUp() ? tr('讨论内容或收件人已变化，请先移除引用', 'Discussion or recipient changed. Remove the quotes first.') :
      unavailable ? tr('请移除不可见的引用或选择原私密收件人', 'Remove unavailable sources or choose the same private recipient') :
      privateMismatch ? tr('请核对私密收件人与 @ 提及', 'Check the private recipient and @ mentions') :
      privateTo ? tr('私密 · 仅发给 ', 'Private · Only to ') + targets[0].name +
        (composer?.hasFollowUp() ? tr(' · 已引用讨论内容，可移除', ' · Discussion quotes added. Remove them below.') : '') :
      mixed ? tr('立即发送 · ', 'Send now · ') + names(targets.filter(member => !waiting.includes(member))) +
        tr('　排队 · ', '　Queue · ') + names(waiting) :
      notes ? t('v2.notes') : !targets.length ? t('v2.selectTarget') :
      t('v2.' + (triggered ? 'all' : targets.length === 1 ? 'single' : relay ? 'pass' : 'each')) +
      ' · ' + targets.map(item => item.name).join(relay ? ' → ' : ', ');
    text.placeholder = notes ? t('v2.noteHint') : t('v2.message');
    byId('send').textContent = notes ? t('v2.saveNote') : busy && !mixed ? tr('排队发送', 'Queue') :
      privateTo ? tr('私密发送', 'Send privately') : t('common.send');
    byId('send').disabled = writing || !!previewError || !!privateMismatch || unavailable || composer?.uploading() ||
      (!request.text && !composer?.detail().attachments.length) || (!targets.length && !notes);
    byId('send').hidden = false;
    byId('stop').hidden = !busy;
    byId('stop').disabled = writing;
    return composer ? { ...request, ...composer.detail(), ...notes && { mode: 'note' } } : request;
  }

  function render(item) {
    const changed = room?.id !== item.id || room?.role !== item.role;
    let privateTo = privacy.value;
    const update = changed || JSON.stringify(room.members) !== JSON.stringify(item.members);
    room = item;
    byId('team-title').textContent = item.name;
    if (changed) {
      byId('urgent').checked = item.draft?.priority === 'urgent';
      text.value = item.role === 'owner' ? storage.getItem('draft:' + item.id) || '' : '';
      privateTo = composer?.restore(item) || '';
    }
    if (composer) {
      const label = tr('公开 · 可选私密', 'Public · Private to…');
      if (update || privacy.getAttribute('aria-label') !== label) {
        const choices = members().map(member => [member.id, tr('私密 · ', 'Private · ') + member.name]);
        if (privateTo && !choices.some(([id]) => id === privateTo)) {
          choices.push([privateTo, tr('私密 · 收件人不可用', 'Private · Unavailable recipient'), true]);
        }
        privacy.setAttribute('aria-label', label);
        privacy.replaceChildren(...options([['', label], ...choices], privateTo));
        privacy.value = privateTo;
      }
      if (!changed) composer.refreshSources();
    }
    if (update) {
      const [savedMode, ...targets] = storage.getItem('route:' + item.id)?.split(',') ??
        (item.draft ? [item.draft.mode, ...item.draft.targets] : []);
      mode.value = savedMode === 'note' ? 'note' : savedMode === 'group' || (composer && savedMode !== 'relay') ? 'group' : 'relay';
      byId('targets').replaceChildren(...members().map(member => {
        const row = checkbox(member.id, member.name, true);
        row.dataset.member = member.id;
        row.title = identity(member);
        row.querySelector('input').checked = !savedMode || targets.includes(member.id);
        return row;
      }));
    }
    const bottom = changed || messages.scrollHeight - messages.scrollTop - messages.clientHeight < 90;
    const turns = room.turns;
    const busy = busyNow();
    const progressById = new Map(room.progress?.map(row => [row.id, row]));
    const previous = new Map(changed ? [] : [...messages.children].map(node => [node.dataset.message, node]));
    const events = room.council?.tasks.flatMap(t => t.history) || [];
    const stages = new Map(events.filter(e => e.type === 'response').map(e => [e.responseId, e]));
    const handoffs = new Map(events.filter(e => e.type === 'dispatch').map(e => [e.sourceId, e.targets]));
    const feed = room.messages.map(message => {
      const step = stages.get(message.id) ?? message.outcome;
      const to = handoffs.get(message.id);
      const before = message.id && previous.get(message.id);
      const canRetry = progressById.get(message.id)?.canRetry;
      const refs = [message.replyTo, ...message.references || []].filter(Boolean);
      const stamp = JSON.stringify([message, step, to, canRetry, busy, room.role, room.artifacts.length, turns.length, t('common.you'),
        refs.map(id => room.messages.find(item => item.id === id)?.text)]);
      if (before?.stamp === stamp) return before;
      const entry = document.createElement('article');
      entry.dataset.message = message.id || '';
      entry.stamp = stamp;
      entry.className = message.role;
      entry.dataset.status = message.status;
      entry.dataset.member = message.memberId || '';
      entry.dataset.turn = message.turnId;
      const user = message.role === 'user';
      const title = label('strong', user ? t(room.role === 'reader' ? 'v2.readBy' : 'common.you') : message.memberName || memberName(message.memberId));
      const prose = user ? message.text : replyText(message.text, message.status !== 'completed');
      const evidence = step?.action && step.text;
      const separate = prose && evidence && !prose.includes(evidence);
      const ignored = prose !== message.text && !step?.action && message.status !== 'running';
      if (!user) {
        const status = ignored && message.status === 'completed' && room.role === 'owner'
          ? tr('回复结束', 'Reply finished') : t('v2.' + message.status);
        title.append(label('span', decisionLabel(step) ?? status));
      }
      if (step || to) {
        const detail = [step && stageLabel(step.stage), to && '→ ' + to.map(memberName).join('、')].filter(Boolean).join(' ');
        title.append(label('span', detail));
      }
      entry.append(title);
      const works = room.artifacts.filter(artifact => artifact.messageId === message.id);
      const generating = !user && message.status === 'running' &&
        /^[ \t]*(?:`{3,}html?\b|<!doctype\s+html\b|<html\b)/im.test(message.text);
      if (works.length || generating) {
        const source = document.createElement('details');
        source.append(label('summary', generating ? t('v2.generating') : t('v2.source')), label('p', message.text));
        entry.append(...works.map(work => button(t('v2.openWork') + ' · ' + work.title, () => openArtifact(room.id, work))), source);
      } else if (message.text) {
        if (user) entry.append(label('p', message.text));
        else {
          if (prose || evidence) renderMarkdown(entry, prose || evidence, label, message.status === 'running');
          if (separate) entry.append(label('blockquote', evidence));
          if (ignored) {
            const notice = label('details', '');
            notice.className = 'directive-source';
            const raw = label('pre', '');
            notice.append(label('summary', tr('协作指令未执行 · 查看原文', 'Directive not executed · Inspect original')), raw);
            notice.ontoggle = () => { raw.textContent = notice.open ? message.text : ''; };
            entry.append(notice);
          }
        }
      }
      if (['failed', 'timed_out', 'interrupted', 'canceled'].includes(message.status)) {
        const note = label('div', message.error || t('v2.' + message.status));
        note.className = 'issue';
        const retryable = room.progress ? canRetry :
          !turns.some(turn => turn.retryOf === message.turnId && turn.targets[0]?.memberId === message.memberId);
        if (room.role === 'owner' && retryable) {
          const retry = button(t('v2.retry') + ' ' + memberName(message.memberId), () =>
            submit('turn.retry', { turnId: message.turnId, memberId: message.memberId }));
          retry.disabled = !room.progress && busy;
          note.append(retry);
        }
        entry.append(note);
      }
      if (composer) messageInfo(entry, message, room, composer, separate ? prose + '\n' + evidence : prose || evidence || '');
      if (history && message.id) history.decorate(entry, message, room);
      if (before && composer) {
        const previousDetails = Map.groupBy(before.querySelectorAll('details'), node => node.className);
        entry.querySelectorAll('details').forEach(node => { node.open = !!previousDetails.get(node.className)?.shift()?.open; });
        before.dataset.status = message.status;
        before.dataset.seq = entry.dataset.seq;
        before.stamp = stamp;
        before.replaceChildren(...entry.childNodes);
        return before;
      }
      return entry;
    });
    if (!feed.length) feed.push(welcome(members().length > 0));
    if (composer) {
      feed.forEach((node, index) => {
        const occupant = messages.children[index];
        if (node !== occupant) messages.insertBefore(node, occupant || null);
      });
      while (messages.children.length > feed.length) messages.lastElementChild.remove();
    } else messages.replaceChildren(...feed);
    if (bottom) messages.scrollTop = messages.scrollHeight;
    const progress = byId('progress');
    // Turn creation order includes drafts withdrawn before delivery.
    const lastId = room.messages.at(-1)?.turnId;
    const last = turns.find(turn => turn.id === lastId);
    progress.dataset.turn = last?.id || '';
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
    if (composer && type === 'message.send') await composer.flush();
    await command(type, { threadId, ...body }).then(() => {
      if (type !== 'message.send') return;
      const key = 'draft:' + threadId;
      if (storage.getItem(key)?.trim() === body.text) storage.removeItem(key);
      if (threadId === room?.id && text.value.trim() === body.text) {
        text.value = '';
        byId('urgent').checked = false;
        composer?.reset();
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
    if (room && !privacy.value) storage.setItem('draft:' + room.id, text.value);
    if (composer) composer.typed();
    else updateComposer();
  };
  mode.onchange = byId('targets').onchange = event => {
    updateComposer(event);
    composer?.changed();
  };
  byId('stop').onclick = () => submit('turn.stop', {});
  function clear() {
    room = null;
    composer?.restore(null);
    text.value = '';
    for (const id of ['messages', 'targets', 'team-title', 'progress', 'works', 'route', 'private-to']) byId(id).replaceChildren();
  }
  return { render, clear, setCommands, updateComposer, composer };
}
