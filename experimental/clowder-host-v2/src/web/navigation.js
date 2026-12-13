import { replyText } from './message-info.js';
import { pdlButton } from './bindings.js';
import { byId, button, check, doing, el, entry, field, modal, tr, words } from './controls.js';

export function projectTag(project, projects) {
  const peers = projects.filter(p => p.name === project.name).sort((a, b) => a.id.localeCompare(b.id));
  const index = peers.findIndex(p => p.id === project.id);
  return project.name + (peers.length > 1 ? ' (' + (index + 1) + '/' + peers.length + ')' : '') +
    ' · ' + project.id.slice(0, 6);
}

export function visibleThreads(rows, mode, key, current) {
  const includes = row => {
    if (mode === 'archive') return row.archived;
    if (mode === 'following') return row.following;
    if (mode === 'unread') return row.unread > 0;
    return !row.archived || row.id === current;
  };
  const match = row => !key || [row.name, row.group, ...row.tags || []].some(v => v?.toLowerCase().includes(key));
  return rows.filter(row => includes(row) && match(row)).sort((a, b) =>
    Number(!!b.pinned) - Number(!!a.pinned) || (mode === 'recent' ? b.updatedAt - a.updatedAt : 0));
}

export function drawNavigation(model, select, t) {
  const list = byId('projects');
  const mode = byId('nav-view').value;
  const key = byId('nav-search').value.trim().toLowerCase();
  const current = model.thread?.id;
  const focus = document.activeElement?.dataset.thread;
  const sections = model.projects.flatMap(project => {
    const threads = visibleThreads(project.threads, mode,
      project.name.toLowerCase().includes(key) ? '' : key, current);
    if (!threads.length) return [];
    const section = el('section');
    const tag = projectTag(project, model.projects);
    const title = pdlButton('', 'folder', () => select(threads[0].id));
    title.dataset.project = project.id;
    title.title = tag;
    const [name, suffix] = [tag.slice(0, -9), project.id.slice(0, 6)];
    title.append(el('span', name), el('small', suffix));
    section.append(title);
    const sort = mode === 'recent' ? () => '' : row => row.pinned ? tr('置顶', 'Pinned') : row.group || '';
    for (const [group, items] of Map.groupBy(threads, sort)) {
      if (group) section.append(el('h3', group, 'nav-group'));
      for (const thread of items) {
        const btn = pdlButton('', 'chat', () => select(thread.id));
        btn.dataset.thread = thread.id;
        const preview = thread.previewRole === 'assistant' ? replyText(thread.preview, thread.previewStatus !== 'completed') : thread.preview;
        btn.title = [thread.name, thread.id.slice(0, 6), preview].filter(Boolean).join(' · ');
        const line = el('span', null, 'nav-name');
        line.append(el('span', (thread.following ? '★ ' : '') + thread.name));
        const meta = [thread.archived && tr('归档', 'Archived'), thread.role !== 'owner' && t('readOnly'),
          thread.pinned && thread.group,
          ...thread.tags?.map(tag => '#' + tag) || [], preview].filter(Boolean);
        if (meta.length) line.append(el('small', meta.join(' · ')));
        btn.append(line);
        if (thread.unread) btn.append(el('b', thread.unread, 'unread'));
        if (thread.id === current) btn.setAttribute('aria-current', 'page');
        section.append(btn);
      }
    }
    section.dataset.latest = String(Math.max(0, ...threads.map(row => Number(row.updatedAt) || 0)));
    return [section];
  });
  if (mode === 'recent') sections.sort((a, b) => b.dataset.latest - a.dataset.latest);
  if (!sections.length) sections.push(el('p', model.projects.length ? tr('没有匹配的对话', 'No matching chats') : t('none')));
  list.replaceChildren(...sections);
  if (focus) [...list.querySelectorAll('[data-thread]')].find(node => node.dataset.thread === focus)?.focus({ preventScroll: true });
}

export function threadSettings({ model, command, select }) {
  const { thread } = model;
  const project = model.projects.find(p => p.id === thread.projectId);
  const link = project.threads.find(row => row.id === thread.id);
  const { dialog, content, fail } = modal('thread-settings', tr('项目和对话', 'Project and chat'));
  const edit = (label, action, body) => {
    const b = button(label, () => doing(b, tr('保存中…', 'Saving…'), async () => {
      const result = await command(action, { threadId: thread.id, ...body() });
      dialog.close();
      if (result?.linkedThreadId) await select(result.linkedThreadId);
    }, fail), 'accent');
    return b;
  };
  const projectName = entry('projectName', project.name);
  const rules = entry('rules', thread.rules || '', 8000, 'textarea');
  const name = entry('name', link.name);
  const group = entry('group', link.group || '');
  const tags = entry('tags', link.tags?.join(', ') || '', 300);
  const pinned = check(tr('置顶', 'Pin'), link.pinned);
  const following = check(tr('关注', 'Follow'), link.following);
  const archived = check(tr('归档', 'Archive'), link.archived);
  const toggles = el('div', null, 'tools');
  toggles.append(pinned, following, archived);
  const form = el('div', null, 'fields');
  form.append(field(tr('对话名称', 'Chat name'), name), field(tr('对话分组', 'Chat group'), group),
    field(tr('标签，逗号分隔', 'Tags, comma separated'), tags), toggles);
  content.append(form, edit(tr('保存对话', 'Save chat'), 'thread.update', () => ({
    name: name.value.trim(), group: group.value.trim(), tags: words(tags.value),
    pinned: pinned.querySelector('input').checked, following: following.querySelector('input').checked,
    archived: archived.querySelector('input').checked,
  })));
  const projectTools = el('div', null, 'tools');
  projectTools.append(field(tr('项目名称', 'Project name'), projectName),
    edit(tr('保存项目名', 'Save project name'), 'project.update', () => ({ name: projectName.value.trim() })));
  content.append(projectTools, field(tr('项目规则', 'Project rules'), rules),
    edit(tr('保存规则', 'Save rules'), 'project.rules', () => ({ rules: rules.value })));
  const proposed = entry('proposed');
  const line = el('div', null, 'tools');
  line.append(field(tr('关联对话名称', 'Linked chat name'), proposed),
    edit(tr('提议新对话', 'Propose chat'), 'thread.propose', () => ({ name: proposed.value.trim() })));
  content.append(line);
  thread.proposals?.forEach(proposal => {
    const actions = el('div', null, 'tools');
    actions.dataset.proposal = proposal.id;
    actions.dataset.status = proposal.status;
    actions.append(el('strong', proposal.name));
    if (proposal.status === 'pending') {
      const id = () => ({ proposalId: proposal.id });
      actions.append(edit(tr('接受', 'Accept'), 'thread.accept', id), edit(tr('拒绝', 'Reject'), 'thread.reject', id),
        edit(tr('撤回', 'Withdraw'), 'thread.withdraw', id));
    } else actions.append(el('small', ({
      accepted: tr('已接受', 'Accepted'), rejected: tr('已拒绝', 'Rejected'), withdrawn: tr('已撤回', 'Withdrawn'),
    })[proposal.status]));
    content.append(actions);
  });
  thread.related?.forEach(related => {
    const jump = button('↗ ' + related.name, () => { dialog.close(); select(related.id); });
    jump.dataset.related = related.id;
    content.append(jump);
  });
}

// Pixel offsets come from the ledger. A projected read event never triggers a
// second write when the thread is already read at the same position.
export function readingPosition(api, showError) {
  const feed = byId('messages');
  let timer, current;
  const record = () => {
    clearTimeout(timer);
    if (current?.role !== 'owner' || document.hidden || !feed.clientHeight) return;
    const position = Math.max(0, Math.round(feed.scrollTop));
    const bottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 48;
    if (current.position === position && (!current.unread || !bottom)) return;
    if (!navigator.onLine) return;
    // A middle-of-chat position must survive navigation without acknowledging
    // any unread replies below it. The ledger records the offset in both cases.
    api('commands', {
      type: 'thread.read', position, markRead: bottom, threadId: current.id, requestId: crypto.randomUUID(),
    }).catch(showError);
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(record, 350);
  };
  feed.addEventListener('scroll', later);
  document.addEventListener('visibilitychange', later);
  return {
    record,
    restore(model) {
      const row = model.thread && model.projects.find(p => p.id === model.thread.projectId)?.threads.find(t => t.id === model.thread.id);
      // The initial projection can arrive while the shell is display:none.
      // Wait for its first measured layout before applying the saved pixel offset.
      if (row && !feed.clientHeight) return;
      const changed = row?.id !== current?.id;
      current = row;
      if (!row) return clearTimeout(timer);
      if (changed && row.position != null) feed.scrollTop = row.position;
      if (changed || row.unread) later();
    },
  };
}
