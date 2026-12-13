import { byId, button, el, identity, popover, tr } from './controls.js';
import { base64 } from './extensions.js';
import { quoteText } from './message-info.js';

function discussionPair(task) {
  return [task.history.find(event => event.type === 'dispatch')?.sourceId, task.sourceId];
}

function followUp(room, recipient) {
  const summary = room.messages.at(-1);
  if (!recipient || summary?.role !== 'assistant' || summary.memberId !== recipient.id ||
    summary.status !== 'completed' || summary.privateTo || summary.editedAt) return;
  const { request } = summary;
  if (!request?.provider || !request.carrier || !request.accountId ||
    ['provider', 'carrier', 'accountId'].some(key => request[key] !== recipient[key])) return;
  // Account settings can refresh before the next thread projection. Check both against the original request.
  const binding = room.followUpBinding;
  if (binding && (binding.memberId !== recipient.id || binding.summaryId !== summary.id)) return;
  if (['model', 'effort'].some(key => {
    const expected = request[key] || null;
    if (binding && (binding[key] || null) !== expected) return true;
    return (recipient[key] != null || !binding) && (recipient[key] || null) !== expected;
  })) return;
  const task = room.council?.tasks.find(item => item.kind === 'discussion' && item.status === 'completed' &&
    item.stage === 'summary' && item.leaderId === recipient.id && item.sourceId === summary.id && !item.sourceChanged);
  if (!task) return;
  const pair = discussionPair(task);
  const question = room.messages.find(message => message.id === pair[0]);
  if (question?.role === 'user' && question.status === 'delivered' && !question.privateTo && !question.editedAt) return pair;
}

export function privateRoute(privateTo) {
  return privateTo ? { privateTo, targets: [privateTo], mode: 'direct', relay: false } : {};
}

export function mentionKey(member, members) {
  const preferred = [member.name, ...member.aliases || []].find(label =>
    label && !label.includes('@') && label.toLowerCase() !== 'all' &&
    !members.some(other => other.id !== member.id &&
      [other.name, other.group, other.id, ...other.aliases || []].some(value => value?.toLowerCase() === label.toLowerCase())));
  return preferred || member.id;
}

export function insertText(text, value, start = text.selectionStart) {
  if (typeof value !== 'string' || !value || value.length + text.value.length - (text.selectionEnd - start) > text.maxLength) {
    throw Error(tr('内容为空或超过输入上限', 'Text is empty or exceeds the limit'));
  }
  text.setRangeText(value, start, text.selectionEnd, 'end');
  text.focus();
  text.oninput();
}

export function bindComposer({ api, storage, view, members, showError, update }) {
  const text = byId('text');
  const mention = byId('mention');
  const target = byId('recipient-picker');
  const file = byId('files');
  const mode = byId('mode');
  const privateTo = byId('private-to');
  const urgent = byId('urgent');
  const sources = byId('sources');
  const checks = () => [...byId('targets').querySelectorAll('input')];
  const canSend = () => view()?.role === 'owner' && members().length > 0 && !privateTo.value;
  const draftStatus = byId('draft-state');
  let uploads = 0;
  const emptyDraft = () => ({ attachments: [], references: [], followUpReferences: [], replyTo: null });
  let draft = emptyDraft(), threadId, saveTimer, saving, pending, typing, routeKey, selection, preview, previewError;
  const currentFollowUp = () => {
    const pair = followUp(view(), members().find(member => member.id === privateTo.value));
    if (pair && draft.followUpReferences.every(id => pair.includes(id))) return pair;
  };
  const detail = () => ({
    references: draft.references, replyTo: draft.replyTo, attachments: draft.attachments,
    ...(draft.followUpReferences.length && { followUpFrom: currentFollowUp()?.[1] }),
  });

  function sourcesView() {
    const remove = (label, discard, kind, id) => {
      const item = button(label + ' ×', () => {
        discard();
        sourcesView();
        changed();
      });
      item.dataset[kind] = id;
      return item;
    };
    const ref = id => {
      const source = view().messages.find(message => message.id === id);
      return source ? quoteText(source, view()).slice(0, 40) : tr('来源已失效', 'Source unavailable');
    };
    const items = [];
    if (draft.replyTo) items.push(remove(tr('回复 ', 'Reply ') + ref(draft.replyTo), () => { draft.replyTo = null; }, 'reply', draft.replyTo));
    draft.references.forEach(id => items.push(remove(tr('引用 ', 'Quote ') + ref(id),
      () => {
        draft.references = draft.references.filter(item => item !== id);
        draft.followUpReferences = draft.followUpReferences.filter(item => item !== id);
      }, 'reference', id)));
    draft.attachments.forEach(file => items.push(remove(file.name,
      () => { draft.attachments = draft.attachments.filter(item => item !== file); }, 'attachment', file.name)));
    sources.replaceChildren(...items);
  }

  function restore(room) {
    if (pending && room?.role === 'owner') pending();
    clearTimeout(saveTimer);
    pending = null;
    threadId = room?.id;
    draft = { ...emptyDraft(), ...room?.draft };
    routeKey = preview = previewError = null;
    draftStatus.textContent = '';
    if (!room) return sources.replaceChildren();
    if (draft.privateTo || storage.getItem('draft:' + threadId) == null) text.value = draft.text || '';
    sourcesView();
    if (room.role !== 'owner') return '';
    if (text.value || draft.text || draft.attachments.length || draft.references.length || draft.replyTo) return draft.privateTo;
    return storage.getItem('private-to:' + threadId) ?? draft.privateTo;
  }

  // Only the kernel expands @ names and groups. Selection in the editor is
  // not a dispatch record and is never used to infer delivery or completion.
  function route(request, enabled) {
    const key = JSON.stringify([threadId, request, members().map(m => [m.id, m.name, m.aliases, m.group])]);
    if (key !== routeKey) {
      routeKey = key;
      preview = previewError = null;
      if (enabled && request.text.includes('@') && !request.text.endsWith('@')) {
        api('route-preview', { threadId, ...request }).then(data => {
          if (key !== routeKey) return;
          preview = data;
          update();
        }, error => {
          if (key !== routeKey) return;
          previewError = error;
          update();
        });
      }
    }
    return { preview, previewError };
  }

  function changed() {
    update();
    if (!threadId || view().role !== 'owner') return;
    const targets = checks().filter(box => box.checked).map(box => box.value);
    const payload = {
      requestId: crypto.randomUUID(), type: 'draft.save', threadId, text: text.value, targets,
      ...(draft.followUpReferences.length && { followUpReferences: draft.followUpReferences }),
      ...(urgent.checked && (privateTo.value || mode.value !== 'note') && { priority: 'urgent' }),
      mode: mode.value === 'note' || targets.length > 1 ? mode.value : undefined, ...detail(), ...privateRoute(privateTo.value),
    };
    clearTimeout(saveTimer);
    draftStatus.textContent = tr('保存草稿中…', 'Saving draft…');
    const save = async () => {
      if (saving) await saving;
      await api('commands', payload).then(() => {
        if (!pending && threadId === payload.threadId && text.value === payload.text) {
          draftStatus.textContent = tr('草稿已保存', 'Draft saved');
        }
      }, error => {
        if (threadId === payload.threadId) draftStatus.textContent = tr('草稿未保存', 'Draft not saved');
        showError(error);
      });
    };
    pending = () => { pending = null; saving = save(); };
    saveTimer = setTimeout(pending, draft.attachments.length ? 0 : 230);
  }

  async function attach(files) {
    if (!files.length) return;
    const id = threadId;
    const bytes = draft.attachments.reduce((n, item) => n + atob(item.data.split(',')[1]).length, 0);
    if (draft.attachments.length + files.length > 8 || files.reduce((n, file) => n + file.size, bytes) > 2 * 1024 * 1024) {
      throw Error(tr('每条消息最多 8 个附件，共 2 MiB', 'Up to 8 files and 2 MiB total per message'));
    }
    uploads++;
    update();
    try {
      const result = await Promise.all(files.map(async file => ({
        name: file.name, type: file.type || 'application/octet-stream', data: await base64(file),
      })));
      if (id !== threadId) return;
      draft.attachments.push(...result);
      sourcesView();
      changed();
    } finally {
      uploads--;
      update();
    }
  }

  async function flush() {
    clearTimeout(saveTimer);
    pending = null;
    await saving;
  }

  function choose(start) {
    const fly = popover(mention, start == null ? mention : text, { up: true, width: 390, name: 'mentions' });
    if (!fly) return;
    typing = fly;
    const pick = key => {
      const offset = start ?? text.selectionStart;
      const prefix = offset && !/\s/.test(text.value[offset - 1]) ? ' ' : '';
      fly.close();
      insertText(text, prefix + '@' + key + ' ', offset);
    };
    const list = members();
    fly.panel.append(button('@all · ' + tr('全部成员', 'All members'), () => pick('all')));
    list.forEach(member => {
      const item = button(identity(member), () => pick(mentionKey(member, list)));
      item.dataset.member = member.id;
      fly.panel.append(item);
    });
    for (const group of new Set(list.map(m => m.group).filter(Boolean))) {
      fly.panel.append(button('@' + group + ' · ' + tr('分组', 'Group'), () => pick(group)));
    }
    if (start == null) fly.panel.firstElementChild.focus();
  }

  function recipients() {
    const fly = popover(target, target, { up: true, width: 450, name: 'recipients' });
    if (!fly) return;
    const boxes = checks();
    fly.panel.append(el('strong', target.textContent));
    const all = button(tr('选择全部', 'Select all'), () => {
      boxes.forEach(input => { input.checked = true; });
      byId('targets').onchange({ type: 'change' });
      fly.close();
    });
    all.disabled = boxes.some(box => box.disabled);
    fly.panel.append(all);
    members().forEach(member => {
      const original = boxes.find(input => input.value === member.id);
      const row = el('label', null, 'tick');
      row.dataset.member = member.id;
      const input = Object.assign(el('input'), {
        type: 'checkbox', disabled: original.disabled,
        checked: selection?.includes(member.id) ?? original.checked,
      });
      input.onchange = () => {
        original.checked = input.checked;
        byId('targets').onchange({ type: 'change' });
      };
      row.append(input, identity(member));
      fly.panel.append(row);
    });
    fly.panel.append(button(tr('完成', 'Done'), () => { fly.close(); text.focus(); }));
    fly.panel.querySelector('input,button:enabled')?.focus();
  }

  file.onchange = () => { attach([...file.files]).catch(showError); file.value = ''; };
  byId('attach').onclick = () => file.click();
  text.onpaste = event => {
    const files = [...event.clipboardData.files];
    if (!files.length) return;
    event.preventDefault();
    const plain = event.clipboardData.getData('text/plain');
    if (plain) insertText(text, plain);
    attach(files).catch(showError);
  };
  text.ondragover = event => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); };
  text.ondrop = event => {
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    attach([...event.dataTransfer.files]).catch(showError);
  };
  urgent.onchange = changed;
  privateTo.onchange = () => {
    if (view().role !== 'owner') return;
    storage.setItem('private-to:' + threadId, privateTo.value);
    draft.references = draft.references.filter(id => !draft.followUpReferences.includes(id));
    draft.followUpReferences = [];
    if (privateTo.value && !text.value && !draft.replyTo && !draft.references.length && !draft.attachments.length) {
      draft.references = currentFollowUp() ?? [];
      draft.followUpReferences = draft.references;
    }
    sourcesView();
    if (privateTo.value) storage.removeItem('draft:' + threadId);
    else storage.setItem('draft:' + threadId, text.value);
    changed();
    text.focus();
  };
  mention.onclick = () => choose();
  target.onclick = recipients;
  return {
    flush, restore, detail, changed, route, canSend, uploading: () => uploads > 0,
    refreshSources() {
      if (draft.replyTo || draft.references.length) sourcesView();
    },
    hasFollowUp: () => draft.followUpReferences.length > 0,
    invalidSource() {
      if (draft.followUpReferences.length && !currentFollowUp()) return true;
      return [draft.replyTo, ...draft.references].filter(Boolean).some(id => {
        const source = view().messages.find(message => message.id === id);
        return !source || (source.privateTo && source.privateTo !== privateTo.value);
      });
    },
    saveBeforeSwitch() {
      clearTimeout(saveTimer);
      if (pending) pending();
      return saving;
    },
    text: () => privateTo.value ? '' : text.value,
    insert: value => insertText(text, value),
    from(message, reply) {
      if (message.privateTo) {
        if ((privateTo.value && privateTo.value !== message.privateTo) ||
          !members().some(member => member.id === message.privateTo)) {
          return showError(Error(tr('请先确认同一位私密收件人', 'Confirm the same private recipient first')));
        }
        privateTo.value = message.privateTo;
        storage.setItem('private-to:' + threadId, privateTo.value);
        storage.removeItem('draft:' + threadId);
      }
      // Selecting an existing suggestion explicitly turns just that source into a manual one.
      if (reply) {
        draft.replyTo = message.id;
        if (draft.followUpReferences.includes(message.id)) draft.references = draft.references.filter(id => id !== message.id);
      } else if (!draft.references.includes(message.id)) draft.references = [...draft.references, message.id];
      draft.followUpReferences = draft.followUpReferences.filter(id => id !== message.id);
      sourcesView();
      changed();
      text.focus();
    },
    reset() {
      draftStatus.textContent = '';
      draft = emptyDraft();
      sourcesView();
    },
    selected(ids) {
      selection = ids;
      mention.hidden = target.hidden = !canSend() || mode.value === 'note';
    },
    typed() {
      changed();
      const before = text.value.slice(0, text.selectionStart);
      if (canSend() && mode.value !== 'note' && /(?:^|\s)@$/.test(before)) choose(before.length - 1);
      else typing?.close();
    },
  };
}
