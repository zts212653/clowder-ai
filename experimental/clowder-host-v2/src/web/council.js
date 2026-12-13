import { byId, button, check, doing, dropdown, el, entry, field, modal, tr } from './controls.js';
import { action, agents, dateTime, drawLive, editAction, memberName, progressRow, refreshRows, statusLabel } from './live.js';

const labels = {
  dispatch: ['派发', 'Dispatch'], response: ['回复', 'Response'], expire: ['到期', 'Expired'],
  'task.blocked': ['受阻', 'Blocked'], 'task.completed': ['已完成', 'Completed'], 'task.timeout': ['超时回交', 'Returned after timeout'],
  discussion: ['讨论', 'Discussion'], workflow: ['协作流程', 'Workflow'], task: ['任务', 'Task'],
  lead: ['发起', 'Lead'], discuss: ['讨论', 'Discuss'], question: ['追问', 'Question'], answer: ['答复', 'Answer'],
  summary: ['汇总', 'Summary'], design: ['设计', 'Design'], implement: ['实现', 'Implement'], review: ['评审', 'Review'],
  test: ['测试', 'Test'], work: ['执行', 'Work'], delegate: ['委托', 'Delegate'],
  approval: ['审批', 'Approval'], mention: ['提到我', 'Mention'], pending: ['待办', 'To do'], resume: ['恢复', 'Resume'],
  stop: ['停止', 'Stop'], receipt: ['回执', 'Receipt'], approve: ['批准', 'Approve'], reject: ['拒绝', 'Reject'],
  modify: ['修改并批准', 'Modify and approve'], withdraw: ['撤回', 'Withdraw'],
  'task.start': ['指定负责人', 'Assign owner'], 'workflow.start': ['设计到测试', 'Design through test'],
  'discussion.start': ['发起讨论', 'Start discussion'], 'task.transfer': ['转交', 'Transfer'],
  'task.return': ['交还上手', 'Return'], 'task.delegate': ['并行委托', 'Delegate'], 'task.wait': ['等待事件', 'Wait for event'],
  'task.run': ['执行', 'Run'], 'task.resume': ['恢复执行', 'Resume'], 'task.stop': ['停止任务', 'Stop task'],
  'task.takeover': ['我来接管', 'Take over'], 'task.complete': ['完成任务', 'Complete'],
  'task.signal': ['事件已到', 'Signal event'], 'approval.request': ['申请审批', 'Request approval'],
};
const word = key => Object.hasOwn(labels, key) ? tr(...labels[key]) : key;
export { word as stageLabel };

export function decisionLabel(event) {
  if (event?.type !== 'response' || event.status !== 'completed' || !['review','test'].includes(event.stage)) return;
  if (event.action === 'pass') return tr('通过', 'Passed');
  if (event.action === 'fail') return tr('未通过', 'Failed');
  return tr('未提交有效判定', 'Missing decision');
}

export function jumpMessage(id) {
  const target = [...byId('messages').children].find(row => row.dataset.message === id);
  if (!target) return;
  target.focus({ preventScroll: true });
  target.scrollIntoView({ block: 'center' });
}

function choices(content, members, label, name, index = 0) {
  const pick = dropdown(label, members.map(m => [m.id, m.name + ' · ' + m.id.slice(0, 6)]), members[index]?.id);
  pick.name = name;
  content.append(field(label, pick));
  return pick;
}

function participants(content, members) {
  const list = el('div', null, 'tools');
  const inputs = members.map(member => {
    const row = check(member.name, true);
    const input = row.querySelector('input');
    input.value = member.id;
    input.name = 'targets';
    row.title = member.id;
    list.append(row);
    return input;
  });
  content.append(list);
  return inputs;
}

export function selectedTargets(inputs, except) {
  const ids = inputs.filter(input => input.checked && input.value !== except).map(input => input.value);
  if (!ids.length) throw Error(tr('请至少邀请另一位成员', 'Invite at least one other member'));
  return ids;
}

function start(thread, type, run) {
  const discussion = type === 'discussion.start';
  const label = word(type);
  const members = agents(thread);
  const { dialog, content, fail } = modal(discussion ? 'discussion-dialog' : 'assignment-dialog', label);
  const text = entry('text', '', 8192, 'textarea');
  text.rows = 4;
  let fields;
  if (discussion) {
    content.append(el('p', tr('用自己的话说出问题。发起人可自行邀请下方成员讨论、交叉追问并汇总。',
      'Describe the question. The lead can invite teammates, ask follow-ups and summarize.'), 'subtle'));
    const leader = choices(content, members, tr('发起人', 'Lead'), 'leaderId');
    content.append(el('strong', tr('可邀请的成员', 'Available participants')));
    const inputs = participants(content, members);
    const sync = () => inputs.forEach(input => { input.parentElement.hidden = input.value === leader.value; });
    leader.onchange = sync;
    sync();
    text.placeholder = tr('例如，大家一起讨论两种方案的风险，互相追问后给出建议。', 'Compare both plans, challenge each other and recommend one.');
    fields = () => ({ leaderId: leader.value, targets: selectedTargets(inputs, leader.value) });
  } else if (type === 'workflow.start') {
    content.append(el('p', tr('实现、评审和测试应由三位不同的成员负责。', 'Implementation, review and testing require three different members.'), 'subtle'));
    const roles = el('div', null, 'fields');
    const designer = choices(roles, members, word('design'), 'designerId');
    const implementer = choices(roles, members, word('implement'), 'implementerId');
    const reviewer = choices(roles, members, word('review'), 'reviewerId', 1);
    const tester = choices(roles, members, word('test'), 'testerId', 2);
    content.append(roles);
    fields = () => ({
      designerId: designer.value, implementerId: implementer.value, reviewerId: reviewer.value, testerId: tester.value,
    });
  } else {
    const owner = choices(content, members, tr('负责人', 'Owner'), 'ownerId');
    content.append(el('p', tr('先登记责任，可在任务面板执行、转交、委托或申请审批。', 'Assign first, then run, transfer, delegate or request approval from the task board.'), 'subtle'));
    fields = () => ({ ownerId: owner.value });
  }
  content.append(field(discussion ? tr('讨论什么', 'Topic') : tr('任务目标', 'Goal'), text));
  if (discussion && !byId('private-to').value && byId('mode').value !== 'note' && byId('text').value.trim()) {
    content.append(button(tr('复制输入框中的文字', 'Copy composer text'), () => {
      text.value = byId('text').value;
      text.focus();
    }));
  }
  content.append(action(label, type, async () => {
    if (!text.value.trim()) throw Error(tr('请填写内容', 'Enter text'));
    await run(type, { ...fields(), text: text.value.trim() });
    dialog.close();
    if (discussion) byId('text').focus();
  }, fail, 'accent'));
  text.focus();
}

function taskCommand(thread, task, type, run, hint) {
  const members = agents(thread).filter(m => m.id !== task.ownerId);
  const ref = { taskId: task.id, revision: task.revision };
  if (!['task.transfer', 'task.delegate', 'task.wait', 'approval.request', 'task.signal', 'task.return', 'task.resume'].includes(type)) {
    return run(type, ref);
  }
  const waiting = type === 'task.wait';
  editAction({
    type, label: word(type), hint: type === 'task.resume' ? hint : undefined,
    required: waiting || type === 'task.delegate' || type === 'approval.request',
    setup(content) {
      if (type === 'task.transfer') {
        const owner = choices(content, members, tr('转交给', 'Transfer to'), 'ownerId');
        return () => ({ ownerId: owner.value });
      }
      if (type === 'task.delegate') {
        const inputs = participants(content, members);
        return () => ({ targets: selectedTargets(inputs) });
      }
      if (waiting || type === 'approval.request') {
        const time = entry(waiting ? 'dueAt' : 'expiresAt', '1800');
        Object.assign(time, { type: 'number', min: '1', step: '1' });
        content.append(field(waiting ? tr('超时回交（秒）', 'Return after (seconds)') :
          tr('审批有效期（秒，留空使用默认值）', 'Expires in seconds (blank for default)'), time));
        const event = entry('eventId', '', 128);
        if (waiting) content.append(field(tr('事件标识（可选）', 'Event ID (optional)'), event));
        return () => {
          if (!waiting && !time.value) return {};
          if (!time.value || !time.checkValidity()) throw Error(tr('请填写正整数秒数', 'Enter whole seconds above zero'));
          return { [time.name]: Date.now() + time.valueAsNumber * 1000, ...(waiting && event.value.trim() && { eventId: event.value.trim() }) };
        };
      }
      if (type === 'task.signal') {
        const event = entry('eventId', task.eventId || '', 128);
        content.append(field(tr('确认事件标识', 'Confirm event ID'), event));
        return () => ({ eventId: event.value.trim() });
      }
    },
    run: body => run(type, { ...ref, ...body }),
  });
}

function taskCard(thread, task, run, fail) {
  const card = el('section', null, 'unit');
  Object.assign(card.dataset, { key: 't:' + task.id, task: task.id, status: task.status });
  const owner = task.ownerType === 'user' ? tr('我', 'Me') : memberName(thread, task.ownerId);
  card.append(el('strong', [word(task.kind), word(task.resumePlan?.stage ?? task.stage), statusLabel(task.status)].filter(Boolean).join(' · ')),
    el('b', tr('当前负责人 · ', 'Owner · ') + owner), el('p', task.text));
  const incomplete = task.history.at(-1)?.incompleteStage;
  let hint = incomplete ? tr(word(incomplete) + '未提交有效结果。', word(incomplete) + ' did not submit a valid result. ') : '';
  if (task.resumePlan) {
    const who = memberName(thread,task.resumePlan.ownerId);
    const phase = word(task.resumePlan.stage);
    hint += tr('恢复后由' + who + '重新提交' + phase + '。', 'Resuming asks ' + who + ' to resubmit ' + phase + '.');
  }
  if (hint) card.append(el('p',hint,incomplete ? 'issue' : 'subtle'));
  const waiting = [task.waitingFor, task.eventId, dateTime(task.dueAt)].filter(Boolean);
  if (waiting.length) card.append(el('small', waiting.join(' · ')));
  for (const branch of task.branches) {
    card.append(el('p', [memberName(thread, branch.ownerId), statusLabel(branch.status), branch.text, branch.error].filter(Boolean).join(' · '), 'branch-event'));
  }
  const tools = el('div', null, 'tools');
  for (const type of task.actions) {
    if (!Object.hasOwn(labels, type)) continue;
    tools.append(action(word(type), type, () => taskCommand(thread, task, type, run, hint), fail, type === 'task.stop' ? 'job-stop' : ''));
  }
  const detail = el('details');
  detail.append(el('summary', tr('责任流转', 'Responsibility history') + ' · ' + task.history.length));
  for (const event of task.history) {
    const owner = event.ownerType === 'user' ? tr('我', 'Me') : memberName(thread, event.ownerId);
    const row = el('p', [dateTime(event.at), word(event.type), word(event.stage), decisionLabel(event), owner].filter(Boolean).join(' · '));
    if (event.type === 'dispatch') {
      const targets = el('span', '→ ' + event.targets.map(id => memberName(thread, id)).join('、'), 'dispatch-targets');
      targets.dataset.sourceId = event.sourceId;
      row.append(' ', targets);
    }
    if (event.text) row.append(' · ' + event.text);
    detail.append(row);
    const source = event.responseId || event.sourceId;
    if (source && thread.messages.some(item => item.id === source)) {
      const jump = button(tr('定位原文', 'Locate'), () => {
        byId('task-board').close();
        jumpMessage(source);
      });
      jump.dataset.source = source;
      detail.append(jump);
    }
  }
  card.append(tools, detail);
  return card;
}

function approvalCard(thread, approval, run, fail, viewer) {
  const card = el('section', null, 'unit approval-card');
  Object.assign(card.dataset, { key: 'a:' + approval.id, approval: approval.id, status: approval.status });
  card.append(el('strong', [tr('审批', 'Approval'), statusLabel(approval.status),
    approval.requestedBy && memberName(thread, approval.requestedBy)].filter(Boolean).join(' · ')),
    el('p', approval.text));
  if (approval.expiresAt) card.append(el('small', tr('到期 · ', 'Expires · ') + dateTime(approval.expiresAt)));
  if (approval.receipt) {
    const { decision, text, at, userId } = approval.receipt;
    const actor = userId && (userId === viewer ? tr('我', 'Me') : tr('用户 ', 'User ') + userId.slice(0,8));
    const line = el('p', [word(decision), actor, text, dateTime(at)].filter(Boolean).join(' · '));
    if (userId) line.title = userId;
    card.append(line);
  }
  if (approval.status === 'pending') {
    const tools = el('div', null, 'tools');
    for (const decision of ['approve', 'modify', 'reject', 'withdraw']) {
      const type = 'approval.decide';
      const decide = body => run(type, { approvalId: approval.id, revision: approval.revision, decision, ...body });
      const b = action(word(decision), type, () => {
        if (decision !== 'modify') return decide({});
        editAction({ label: word(decision), type, value: approval.text, run: decide });
      }, fail, decision === 'approve' ? 'accent' : '');
      b.dataset.decision = decision;
      tools.append(b);
    }
    card.append(tools);
  }
  return card;
}

function inboxCard(item, command, back, fail) {
  const card = el('section', null, 'unit inbox-row');
  const { threadId } = item;
  Object.assign(card.dataset, { key: item.id, inboxItem: item.id, read: String(item.read) });
  const badges = [!item.read && tr('未读', 'Unread'), item.pending && tr('待处理', 'Pending'),
    item.approvalStatus && statusLabel(item.approvalStatus), item.muted ? tr('已静音', 'Muted') : item.silent && tr('静音期间收到', 'Received while muted')];
  card.append(el('strong', [word(item.type), item.threadName].join(' · ')), el('p', item.text),
    el('small', [...badges, dateTime(item.at)].filter(Boolean).join(' · ')));
  const tools = el('div', null, 'tools');
  tools.append(action(tr('回原对话', 'Open chat'), 'inbox.open', () => back(item), fail));
  if (!item.read) tools.append(action(tr('标为已读', 'Mark read'), 'inbox.read',
    () => command('inbox.read', { threadId, itemId: item.id }), fail));
  tools.append(action(item.muted ? tr('取消静音', 'Unmute chat') : tr('静音此对话', 'Mute chat'), 'inbox.mute',
    () => command('inbox.mute', { threadId, muted: !item.muted }), fail));
  if (item.takeoverRevision != null) tools.append(action(word('task.takeover'), 'task.takeover',
    () => command('task.takeover', { threadId, taskId: item.taskId, revision: item.takeoverRevision }), fail, 'accent'));
  card.append(tools);
  return card;
}

export function bindCouncil({ getModel, command, select, showError }) {
  const discuss = byId('discuss');
  const tasks = byId('tasks-open');
  const inbox = byId('inbox-open');
  let board, mail;

  const bound = thread => (type, data) => command(type, { threadId: thread.id, ...data });

  function draw() {
    const { thread, inbox: alerts, userId } = getModel();
    const active = thread?.role === 'owner' ? thread : null;
    const run = bound(active);
    const pending = active?.council?.approvals.filter(row => row.status === 'pending') || [];
    tasks.hidden = !active;
    tasks.textContent = pending.length ? tr('待审批 ', 'Awaiting approval ') + pending.length : tr('任务与审批', 'Tasks and approvals');
    tasks.dataset.pending = String(pending.length);
    discuss.textContent = active && agents(active).length === 3 ? tr('三猫讨论', 'Discuss with three') : tr('发起讨论', 'Discuss');
    discuss.title = tr('由一位成员发起，邀请其他成员讨论并汇总', 'Choose a lead to invite others and summarize');
    inbox.textContent = tr('收件箱', 'Inbox') + (alerts?.unread ? ' · ' + alerts.unread + tr(' 未读', ' unread') : '') +
      (alerts?.pending ? ' · ' + alerts.pending + tr(' 待处理', ' pending') : '');
    inbox.dataset.unread = String(alerts?.unread || 0);
    drawLive(active, run, showError);
    if (mail?.dialog.open) {
      const { list, fail, filter, dialog } = mail;
      const items = alerts?.items || [];
      const back = async item => {
        dialog.close();
        await select(item.threadId);
        if (getModel().thread?.id !== item.threadId) return;
        jumpMessage(item.sourceId);
        if (item.approvalId || item.taskId) openBoard(item);
      };
      refreshRows(list, [items, filter.value], () => {
        const rows = items.filter(item => filter.value === 'all' || (filter.value === 'unread' ? !item.read : item.pending));
        return rows.length ? rows.map(item => inboxCard(item, command, back, fail)) : [el('p', tr('没有符合条件的提醒。', 'No matching notifications.'))];
      });
    }
    if (!board?.dialog.open || !active) return;
    const { fail, list, filter } = board;
    const { council = { tasks: [], approvals: [] }, progress = [] } = active;
    board.mute.textContent = council.muted ? tr('取消静音', 'Unmute') : tr('静音此对话', 'Mute chat');
    board.mute.setAttribute('aria-pressed', String(!!council.muted));
    for (const launch of board.launchers) launch.disabled = agents(active).length < launch.minimum;
    refreshRows(list, [council, progress, active.members, filter.value], () => {
      const show = kind => filter.value === 'all' || filter.value === kind;
      const rows = [];
      if (show('approvals')) rows.push(...pending.map(item => approvalCard(active, item, run, fail, userId)));
      if (show('tasks')) rows.push(...council.tasks.map(task => taskCard(active, task, run, fail)));
      if (show('progress')) rows.push(...progress.map(item => progressRow(active, item, run, fail, true)));
      if (show('approvals')) rows.push(...council.approvals.filter(row => row.status !== 'pending').map(item => approvalCard(active, item, run, fail, userId)));
      return rows.length ? rows : [el('p', tr('这里会显示任务进度、负责人和审批回执。', 'Tasks, owners and approval receipts will appear here.'), 'subtle')];
    });
  }

  function openBoard(focus) {
    const { thread } = getModel();
    if (thread?.role !== 'owner') return;
    const sheet = modal('task-board', tr('任务、审批与进度', 'Tasks, approvals and progress'));
    const tools = el('div', null, 'tools');
    const filter = dropdown(tr('查看', 'Show'), [
      ['all', tr('全部', 'All')], ['tasks', tr('责任任务', 'Assigned tasks')], ['approvals', tr('审批记录', 'Approvals')],
      ['progress', tr('成员进度', 'Member progress')],
    ], 'all');
    filter.onchange = draw;
    filter.id = 'task-view';
    tools.append(filter);
    const launchers = [];
    for (const [type, minimum] of [['task.start', 1], ['discussion.start', 2], ['workflow.start', 3]]) {
      const launch = button(word(type), () => {
        const latest = getModel().thread;
        start(latest, type, bound(latest));
      });
      launch.dataset.start = type;
      launch.minimum = minimum;
      launchers.push(launch);
      launch.title = tr('至少需要 ', 'Requires ') + minimum + tr(' 位成员', ' members');
      tools.append(launch);
    }
    const list = el('div', null, 'job-list');
    const mute = button('', () => doing(mute, '…', () => {
      const current = getModel().thread;
      return bound(current)('inbox.mute', { muted: !current.council.muted });
    }, sheet.fail).then(draw));
    mute.dataset.action = 'inbox.mute';
    tools.append(mute);
    board = { ...sheet, list, filter, launchers, mute };
    sheet.dialog.addEventListener('close', () => { if (board?.dialog === sheet.dialog) board = null; });
    sheet.content.append(tools, list);
    draw();
    if (focus) {
      const target = [...list.children].find(item => focus.approvalId ? item.dataset.approval === focus.approvalId : item.dataset.task === focus.taskId);
      target?.scrollIntoView({ block: 'center' });
      target?.querySelector('button')?.focus({ preventScroll: true });
    }
  }

  tasks.onclick = () => openBoard();
  discuss.onclick = () => {
    const { thread } = getModel();
    start(thread, 'discussion.start', bound(thread));
  };
  inbox.onclick = () => {
    const sheet = modal('inbox-dialog', tr('收件箱', 'Inbox'));
    const filter = dropdown(tr('提醒范围', 'Notifications'), [
      ['all', tr('全部提醒', 'All notifications')], ['pending', tr('待处理', 'Pending')], ['unread', tr('未读', 'Unread')],
    ], 'all');
    filter.onchange = draw;
    const list = el('div', null, 'job-list');
    mail = { ...sheet, filter, list };
    sheet.dialog.addEventListener('close', () => { if (mail?.dialog === sheet.dialog) mail = null; });
    sheet.content.append(filter, list);
    draw();
  };
  return { draw };
}
