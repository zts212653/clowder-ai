import { byId, button, check, el, entry, field, modal, tr, words } from './controls.js';
import { action, dateTime, editAction, memberName } from './live.js';
import { quoteText } from './message-info.js';
import { jumpMessage } from './council.js';
import { excerptSelector, outputSheet, replaySheet, sources } from './archive-output.js';
import { sessionRows } from './archive-sessions.js';

function messageMeta(thread, item) {
  return [item.privateTo && tr('私密 · ', 'Private · ') + memberName(thread, item.privateTo),
    item.editedAt && tr('已编辑', 'Edited'), ...(item.tags || []).map(tag => '#' + tag)].filter(Boolean).join(' · ');
}

function messageActions(item, { run, go, locate, fail }) {
  const tools = el('div', null, 'tools archive-actions');
  const ref = { messageId: item.id };
  tools.append(action(tr('定位', 'Locate'), 'archive.locate', () => locate(item), fail));
  for (const origin of item.origin || []) {
    const original = action(tr('查看来源 · ', 'Open source · ') + origin.kind, 'archive.locate', () => locate(origin), fail);
    original.dataset.origin = origin.messageId;
    tools.append(original);
  }
  const commands = [
    [item.canEdit, 'message.edit', tr('编辑', 'Edit'), item.text, tr('保存后，引用旧版本的转发和分支副本将失效。', 'Copies referencing this version will be invalidated.')],
    [item.canTag, 'message.tag', tr('标签', 'Tags'), item.tags?.join(', '), tr('用逗号分隔。留空可清除标签。', 'Separate tags with commas. Leave blank to remove tags.')],
    [item.canWithdraw, 'message.withdraw', tr('撤回', 'Withdraw'), '', tr('撤回后无法恢复。需要恢复时请改用回收站。', 'Withdrawal is permanent. Use Trash if you may need to restore this message.')],
    [item.canTrash, 'message.trash', tr('移入回收站', 'Move to trash'), '', tr('相关答复与副本也将隐藏。可在回收站恢复。', 'Related replies and copies will be hidden. You can restore this message from Trash.')],
  ];
  for (const [enabled, type, label, value, hint] of commands) {
    if (!enabled) continue;
    tools.append(action(label, type, () => {
      const sheet = editAction({ label, type, value, hint, required: type !== 'message.tag',
        input: type === 'message.edit' || type === 'message.tag',
        run: body => run(type, { ...ref, ...type === 'message.tag' ? { tags: words(body.text) } : body }),
      });
      sheet.dialog.dataset.source = item.id;
    }, fail));
  }
  if (item.canForward) {
    const label = tr('由此分支', 'Branch here');
    const type = 'thread.branch';
    tools.append(action(label, type, () => {
      const sheet = editAction({
        label, type, input: false,
        hint: tr('在同项目复制截至此条的可转发公开记录，不含私密消息或本机客户端会话。', 'Copy eligible public history through this point. Private messages and local sessions stay here.'),
        setup(content) {
          const name = entry('name');
          const consent = check(tr('同意复制上述公开记录', 'Allow copying this public history'));
          const accept = consent.querySelector('input');
          accept.name = 'authorize';
          content.append(field(tr('分支名称', 'Branch name'), name), consent);
          return () => {
            if (!name.value.trim() || !accept.checked) throw Error(tr('请填写名称并确认授权。', 'Enter a name and confirm access.'));
            return { name: name.value.trim(), authorize: true };
          };
        },
        run: async fields => {
          const result = await run(type, { ...ref, ...fields });
          await go(result.branchThreadId);
        },
      });
      sheet.dialog.dataset.source = item.id;
    }, fail));
  }
  return tools;
}

function recordCard(item, state) {
  const { thread, picked, count, fail, run, trash } = state;
  const card = el('section', null, 'unit history-record');
  card.dataset.record = item.id;
  const name = item.memberName || memberName(thread, item.memberId) || tr('用户', 'User');
  card.append(el('strong', [name, dateTime(item.timestamp), messageMeta(thread, item)].filter(Boolean).join(' · ')),
    el('p', quoteText(item, thread), 'record-body'));
  if (trash) {
    card.append(action(tr('恢复', 'Restore'), 'message.restore', () => run('message.restore', { messageId: item.id }), fail));
    return card;
  }
  const list = el('div', null, 'archive-choices');
  for (const { title, selector, text } of sources(item, thread.role === 'owner')) {
    const key = JSON.stringify(selector);
    const choice = check(title, picked.has(key));
    const input = choice.querySelector('input');
    input.name = 'source';
    input.dataset.kind = selector.kind;
    input.dataset.messageId = item.id;
    if (selector.blockId) input.dataset.blockId = selector.blockId;
    if (selector.seq != null) input.dataset.seq = selector.seq;
    input.onchange = () => {
      if (input.checked) picked.set(key, selector);
      else picked.delete(key);
      count();
    };
    list.append(choice);
    if (text != null) {
      const preview = el('details');
      preview.append(el('summary', tr('查看片段', 'Preview excerpt')), el('pre', text));
      list.append(preview);
    }
  }
  card.append(list);
  if (thread.role === 'owner' && item.role === 'assistant' && item.text) {
    const excerpt = el('details', null, 'cli-excerpt');
    const text = entry('excerpt', item.text, item.text.length, 'textarea');
    // Windows Chromium disables Shift+Arrow selection in readonly textareas.
    // Keep native selection but block edits. Content still comes from the ledger.
    text.setAttribute('aria-readonly', 'true');
    text.spellcheck = false;
    text.onbeforeinput = event => event.preventDefault();
    text.oninput = () => { text.value = item.text; };
    text.rows = 5;
    const chunks = el('div', null, 'chips');
    const update = () => {
      chunks.replaceChildren(...[...picked].filter(([, row]) => row.messageId === item.id && row.start != null).map(([key, row]) => {
        const control = button('CLI · ' + item.text.slice(row.start, Math.min(row.end, row.start + 32)) + ' ×', () => {
          picked.delete(key);
          update();
        });
        Object.assign(control.dataset, { start: row.start, end: row.end });
        return control;
      }));
      count();
    };
    excerpt.append(el('summary', tr('选取 CLI 正文片段', 'Select part of the CLI response')),
      field(tr('拖选或用键盘选中下方文字', 'Select text with the mouse or keyboard'), text),
      action(tr('加入所选片段', 'Add excerpt'), 'archive.excerpt', () => {
        const selector = excerptSelector(item, text.selectionStart, text.selectionEnd);
        picked.set(JSON.stringify(selector), selector);
        update();
      }, fail));
    update();
    card.append(excerpt, chunks);
  }
  card.append(messageActions(item, state));
  return card;
}

export function bindHistory({ getModel, api, command, select }) {
  let openView;
  const refresh = () => openView?.refresh();

  function open(focusId) {
    const { thread } = getModel();
    const threadId = thread.id;
    const { content, dialog, fail } = modal('history-dialog', tr('对话历史与导出', 'Chat history and export'));
    let tab = 'records', stamp, epoch = 0, search = 0;
    const picked = new Map();
    const run = (type, data) => command(type, { threadId, ...data });
    const archive = async (type, data, id = threadId) => {
      const before = epoch;
      const result = await api('archive', { threadId: id, type, ...data });
      if (!dialog.open || epoch !== before) throw Error(tr('记录已更新，请重新选择。', 'History changed. Review your selection again.'));
      return result;
    };
    const go = async (id, messageId) => {
      dialog.close();
      if (threadId !== id) await select(id);
      if (getModel().thread?.id === id && messageId) jumpMessage(messageId);
    };
    const locate = async item => {
      const { message } = await archive('locate', { messageId: item.messageId || item.id }, item.threadId);
      await go(message.threadId, message.id);
    };
    const tabs = el('div', null, 'tools archive-tabs');
    const searchBox = el('form', null, 'tools archive-search');
    const query = entry('query', '', 500);
    const tag = entry('tag');
    query.type = 'search';
    query.id = 'history-query';
    tag.id = 'history-tag';
    const actions = el('div', null, 'tools archive-toolbar');
    const output = el('div', null, 'job-list');
    const summary = el('small');
    summary.setAttribute('role', 'status');
    const count = () => {
      summary.textContent = tr('已选 ', 'Selected ') + picked.size;
      preview.disabled = !picked.size;
    };
    const controls = (name, type, work) => action(name, type, work, fail);
    const showOutput = async chosen => {
      const packet = await archive(chosen ? 'selection' : 'export', chosen ? { items: [...picked.values()] } : {});
      if (!packet.items.length) throw Error(tr('没有可导出的记录。', 'No records to export.'));
      const { projects, thread: latest } = getModel();
      outputSheet({ packet, thread: latest, project: projects.find(row => row.id === latest.projectId), chosen, archive, run, go });
    };
    const preview = controls(tr('预览、转发与导出', 'Preview, forward and export'), 'archive.selection', () => showOutput(true));
    preview.className = 'accent';
    actions.append(summary, preview,
      controls(tr('导出全部', 'Export all'), 'archive.export', () => showOutput(false)),
      controls(tr('回放', 'Replay'), 'archive.replay', async () => {
        const data = await archive('replay');
        if (!data.messages.length) throw Error(tr('没有可回放的消息。', 'No messages to replay.'));
        replaySheet(data.messages, locate, getModel().thread);
      }),
      button(tr('取消选择', 'Clear selection'), () => {
        picked.clear();
        output.querySelectorAll('[name=source]').forEach(box => { box.checked = false; });
        output.querySelectorAll('.chips').forEach(group => group.replaceChildren());
        count();
      }));
    const find = el('button', tr('搜索', 'Search'));
    find.type = 'submit';
    find.dataset.action = 'archive.search';
    searchBox.append(field(tr('搜索历史', 'Search history'), query), field(tr('标签', 'Tag'), tag), find,
      button(tr('重置', 'Reset'), () => {
        query.value = tag.value = '';
        show();
      }));
    searchBox.onsubmit = event => { event.preventDefault(); show(); };
    for (const [key, title] of [
      ['records', tr('消息', 'Messages')], ['sessions', tr('会话链与交接', 'Sessions and handoffs')], ['trash', tr('回收站', 'Trash')],
    ]) {
      if (key !== 'records' && thread.role !== 'owner') continue;
      const control = button(title, () => { tab = key; show(); });
      control.dataset.view = key;
      tabs.append(control);
    }
    const head = el('div', null, 'archive-head');
    head.append(tabs, searchBox, actions);
    content.append(head, output);
    count();

    async function show() {
      const seq = ++search;
      fail();
      const current = getModel().thread;
      const state = { thread: current, go, run, fail, picked, count, locate, trash: tab === 'trash' };
      searchBox.hidden = actions.hidden = tab !== 'records';
      for (const node of tabs.children) node.setAttribute('aria-pressed', String(node.dataset.view === tab));
      let rows;
      if (tab === 'sessions') {
        rows = sessionRows(state);
      } else {
        let messages = tab === 'trash' ? current.trash || [] : current.messages.filter(item => item.status !== 'running').toReversed();
        if (tab === 'records' && (query.value.trim() || tag.value.trim())) {
          output.replaceChildren(el('p', tr('正在查找…', 'Searching…')));
          const data = await archive('search', {
            query: query.value.trim() || undefined, tag: tag.value.trim() || undefined,
          }).catch(error => { if (seq === search) fail(error); });
          if (seq !== search) return;
          if (!data) return output.replaceChildren();
          const visible = new Set(data.messages.map(item => item.id));
          messages = messages.filter(item => visible.has(item.id));
        }
        rows = messages.map(item => recordCard(item, state));
      }
      output.replaceChildren(...(rows.length ? rows : [el('p', tr('暂无匹配记录。', 'No matching records.'), 'subtle')]));
      if (focusId) {
        const row = rows.find(item => item.dataset.record === focusId);
        if (row) {
          row.setAttribute('data-focus', '');
          row.scrollIntoView({ block: 'center' });
          row.querySelector('input')?.focus({ preventScroll: true });
        }
        focusId = null;
      }
    }

    openView = {
      refresh() {
        if (!dialog.open) return;
        const { thread: current, projects } = getModel();
        if (current?.id !== threadId || current.role !== thread.role) return dialog.close();
        const visible = current.messages.filter(item => item.status !== 'running');
        const project = projects.find(p => p.id === current.projectId);
        const next = JSON.stringify([visible, current.members, current.trash, current.sessions, current.summaries,
          current.handoffs, current.branches, project.threads.map(t => [t.id, t.role, t.name])]);
        if (next === stamp) return;
        epoch++;
        stamp = next;
        for (const id of ['export-dialog', 'replay-dialog']) byId(id)?.close();
        const edit = byId('action-dialog');
        if (edit?.dataset.source && !visible.some(row => row.id === edit.dataset.source)) edit.close();
        const keys = new Set(visible.flatMap(item => sources(item, current.role === 'owner').map(source => JSON.stringify(source.selector))));
        for (const [key, item] of picked) {
          if (item.start != null && visible.some(row => row.id === item.messageId && row.role === 'assistant' &&
            item.end <= row.text.length && current.role === 'owner')) continue;
          if (!keys.has(key)) picked.delete(key);
        }
        count();
        show();
      },
    };
    dialog.addEventListener('close', () => { openView = null; search++; });
    refresh();
  }

  byId('history-open').onclick = () => open();
  function decorate(node, item, thread) {
    const meta = messageMeta(thread, item);
    if (meta) node.querySelector('strong').append(el('span', meta, 'message-meta'));
    const tools = node.querySelector('.message-tools') || el('div', null, 'message-tools');
    const history = button(tr('历史与操作', 'History and actions'), () => open(item.id));
    history.dataset.history = item.id;
    tools.append(history);
    if (!tools.parentElement) node.append(tools);
  }
  return { refresh, decorate };
}
