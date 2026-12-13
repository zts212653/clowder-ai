import { byId, button, doing, el, entry, field, format, modal, tr } from './controls.js';
import { replyText } from './message-info.js';

// SSE is an invalidation stream. A reset also fences off all in-flight GETs,
// including those from an earlier ledger whose cursor may have been higher.
export function projectionGate(cursor) {
  let generation = 0, announced = cursor;
  return {
    start: () => ({ generation: ++generation, after: announced }),
    current: request => request.generation === generation,
    event(type, id) {
      if (type === 'projection.reset') {
        generation++;
        cursor = announced = 0;
      } else {
        if (id <= announced) return false;
        announced = id;
      }
      return true;
    },
    commit(request, head) {
      if (request.generation !== generation || head < cursor || head < request.after) return false;
      cursor = head;
      announced = Math.max(announced, head);
      return true;
    },
  };
}

// After a command, redraw the open dialog only once the latest foreground read has applied.
// A burst of SSE invalidations must not continuously preempt the read already in progress.
export function projectionReader(read) {
  let latest;
  function pull() {
    const current = read().then(() => current === latest ? undefined : latest);
    latest = current;
    return current;
  }
  function invalidate() {
    const prior = latest;
    const refresh = () => prior === latest ? pull() : undefined;
    return prior ? prior.then(refresh, refresh) : pull();
  }
  return { pull, invalidate };
}

export function moveRequest(queue, index, delta) {
  const order = queue.items.map(item => item.id);
  order.splice(index + delta, 0, ...order.splice(index, 1));
  return { revision: queue.revision, order };
}

export const memberName = (thread, id) => thread.members.find(m => m.id === id)?.name ||
  thread.roster?.find(m => m.id === id)?.name || id;
export const dateTime = at => at ? new Date(at).toLocaleString(document.documentElement.lang) : '';
export const agents = thread => thread.members.filter(m => m.carrier !== 'mcp');

export function statusLabel(status) {
  const labels = {
    running: ['运行中', 'Running'], queued: ['排队中', 'Queued'], backoff: ['等待重试', 'Retry scheduled'],
    waiting: ['等待中', 'Waiting'], completed: ['已完成', 'Completed'], failed: ['失败', 'Failed'],
    canceled: ['已取消', 'Canceled'], interrupted: ['已中断', 'Interrupted'], timed_out: ['超时', 'Timed out'],
    active: ['待执行', 'Ready'], blocked: ['受阻', 'Blocked'], stopped: ['已停止', 'Stopped'],
    pending: ['待处理', 'Pending'], approval: ['待审批', 'Awaiting approval'], expired: ['已过期', 'Expired'],
    approved: ['已批准', 'Approved'], modified: ['已修改', 'Modified'], rejected: ['已拒绝', 'Rejected'],
    not_sent: ['未投递', 'Not sent'], submitting: ['提交中', 'Submitting'], unknown: ['结果未知', 'Unknown outcome'],
    withdrawn: ['已撤回', 'Withdrawn'], sent: ['已发出', 'Sent'], delivered: ['已送达', 'Delivered'],
  };
  return Object.hasOwn(labels, status) ? tr(...labels[status]) : status;
}

export function action(label, type, run, fail, style) {
  const control = button(label, () => doing(control, '…', run, fail), style);
  control.dataset.action = type;
  return control;
}

export function editAction({ label, type, run, value = '', hint, required = true, input = true, setup }) {
  const sheet = modal('action-dialog', label);
  const { content, fail, dialog } = sheet;
  const text = entry('text', value, 16000, 'textarea');
  text.rows = 4;
  if (hint) content.append(el('p', hint, 'subtle'));
  const fields = setup?.(content);
  if (input) content.append(field(required ? tr('内容', 'Text') : tr('补充说明（可选）', 'Optional note'), text));
  const confirm = action(label, type, async () => {
    if (input && required && !text.value.trim()) throw Error(tr('请填写内容', 'Enter text'));
    await run({ ...(input && { text: text.value.trim() }), ...fields?.() });
    dialog.close();
  }, fail, 'accent');
  content.append(confirm);
  (input ? text : content.querySelector('input,select,button'))?.focus();
  return sheet;
}

// Repaint projected rows independently of the text editor and restore the
// active control by identity. A removed row must not donate focus to a peer.
export function refreshRows(root, stamp, build) {
  const next = JSON.stringify([document.documentElement.lang, stamp]);
  if (next === root.stamp) return;
  root.stamp = next;
  const focused = document.activeElement;
  const key = focused.closest('[data-key]')?.dataset.key;
  const retainFocus = root.contains(focused) && key;
  const expanded = new Set([...root.querySelectorAll('details[open]')].map(d => d.closest('[data-key]')?.dataset.key));
  const top = root.scrollTop;
  root.replaceChildren(...build());
  root.querySelectorAll('[data-key]').forEach(row => {
    if (expanded.has(row.dataset.key) && row.querySelector('details')) row.querySelector('details').open = true;
    if (retainFocus && key === row.dataset.key) {
      const same = [...row.querySelectorAll('button,summary')].find(item => item.tagName === focused.tagName &&
        ['action', 'decision', 'move', 'source'].every(name => item.dataset[name] === focused.dataset[name]));
      same?.focus({ preventScroll: true });
    }
  });
  root.scrollTop = top;
}

function queueRow(thread, index, run, fail) {
  const { queue } = thread;
  const item = queue.items[index];
  const row = el('div', null, 'job-line');
  Object.assign(row.dataset, { key: 'q:' + item.id, queueId: item.id, status: item.status });
  const names = item.targets.map(id => memberName(thread, id)).join('、');
  const label = [item.privateTo && tr('私密', 'Private'), item.priority === 'urgent' && tr('加急', 'Urgent'), statusLabel(item.status), names].filter(Boolean);
  const summary = el('div', null, 'job-description');
  summary.append(el('b', label.join(' · ')), el('span', item.text));
  summary.title = item.text;
  const reason = [item.reason, dateTime(item.retryAt)].filter(Boolean).join(' · ');
  if (reason) summary.append(el('small', reason));
  const tools = el('div', null, 'job-actions');
  const source = { messageId: item.id, revision: queue.revision };
  const edit = tr('编辑', 'Edit');
  if (item.canEdit) tools.append(action(edit, 'queue.edit', () => {
    const sheet = editAction({ label: edit, type: 'queue.edit', value: item.text, run: body => run('queue.edit', { ...source, ...body }) });
    sheet.dialog.dataset.queueEdit = item.id;
  }, fail));
  if (item.canWithdraw) tools.append(action(tr('撤回', 'Withdraw'), 'queue.withdraw', () => run('queue.withdraw', source), fail, 'job-stop'));
  if (item.canSteer) tools.append(action(tr('立即引导', 'Steer now'), 'queue.steer', () => run('queue.steer', source), fail));
  for (const delta of [-1, 1]) {
    if (!queue.items[index + delta]) continue;
    const move = action(delta < 0 ? '↑' : '↓', 'queue.reorder', () => run('queue.reorder', moveRequest(queue, index, delta)), fail);
    move.dataset.move = delta < 0 ? 'up' : 'down';
    move.title = delta < 0 ? tr('上移', 'Move up') : tr('下移', 'Move down');
    move.setAttribute('aria-label', move.title);
    tools.append(move);
  }
  row.append(summary, tools);
  return row;
}

export function progressRow(thread, item, run, fail, board = false) {
  const row = el('div', null, board ? 'unit record' : 'job-line');
  Object.assign(row.dataset, {
    key: 'p:' + item.id, [board ? 'recordId' : 'progressId']: item.id,
    status: item.status, member: item.memberId, turn: item.turnId,
  });
  const description = el('div', null, 'job-description');
  const task = item.taskId && thread.council?.tasks.find(row => row.id === item.taskId);
  const owner = task?.ownerType === 'user' ? tr('我', 'Me') : memberName(thread, item.memberId);
  const title = [item.privateTo && tr('私密', 'Private'), owner, statusLabel(item.status)].filter(Boolean).join(' · ');
  const why = [item.reason, dateTime(item.retryAt)].filter(Boolean).join(' · ');
  const text = item.taskId ? item.text : replyText(item.text, item.status !== 'completed');
  const preview = !board && item.status === 'running' ? '' : text;
  description.append(el('b', title));
  if (preview) description.append(el('span', preview));
  description.title = [title, preview, why].filter(Boolean).join('\n');
  if (why) description.append(el('small', why));
  const tools = el('div', null, 'job-actions');
  const target = { turnId: item.turnId, memberId: item.memberId };
  if (item.canStop) tools.append(action(item.stopsTask ? tr('停止此任务', 'Stop task') : tr('打断', 'Interrupt'), 'turn.stop', () => run('turn.stop', target), fail, 'job-stop'));
  for (const [enabled, type, label, hint] of [
    [item.canAppend, 'turn.append', tr('追加', 'Append'), tr('向正在运行的成员补充信息。', 'Add information to this running task.')],
    [item.canSteer, 'turn.steer', tr('引导', 'Steer'), tr('中断本次执行，按新指示重新开始。', 'Interrupt this run and restart with new instructions.')],
  ]) {
    if (enabled) tools.append(action(label, type, () => {
      editAction({ label, type, hint, run: body => run(type, { ...target, ...body }) });
    }, fail));
  }
  if (item.canRetry) tools.append(action(tr('重试', 'Retry'), 'turn.retry', () => run('turn.retry', target), fail));
  const trace = el('details', null, 'job-trace');
  const events = (item.events || []).filter(event => event.type !== 'delta');
  trace.append(el('summary', tr('轨迹', 'Trace') + ' · ' + events.length));
  trace.append(el('small', dateTime(item.updatedAt)), el('p', text));
  if (why) trace.append(el('p', why));
  for (const attempt of item.attempts || []) {
    trace.append(el('small', [tr('投递 ', 'Attempt ') + attempt.attempt, statusLabel(attempt.status),
      dateTime(attempt.started), dateTime(attempt.ended), attempt.reason].filter(Boolean).join(' · ')));
  }
  for (const note of item.appends || []) trace.append(el('p', [tr('追加', 'Append'), statusLabel(note.status), note.text].join(' · ')));
  for (const event of events) {
    const line = el('div', null, 'trace-row');
    line.dataset.type = event.type;
    line.append(el('small', [event.type, event.name, event.toolId, dateTime(event.at ?? event.timestamp)].filter(Boolean).join(' · ')));
    if (['tool.result', 'quota'].includes(event.type) && event.result != null) line.append(el('pre', format(event.result)));
    trace.append(line);
  }
  row.append(description, tools, trace);
  return row;
}

export function drawLive(thread, run, fail) {
  const root = byId('live-actions');
  const queue = thread?.queue;
  const editor = byId('action-dialog');
  const editing = editor?.dataset.queueEdit;
  if (editing && !queue?.items.some(row => row.id === editing && row.canEdit)) editor.close();
  const rows = (thread?.progress || []).filter(item => item.canStop || item.canSteer || item.canAppend ||
    ['waiting', 'running', 'backoff'].includes(item.status));
  refreshRows(root, [thread?.id, queue, rows, thread?.members], () => [
    ...queue?.items.map((_, index) => queueRow(thread, index, run, fail)) || [],
    ...rows.map(item => progressRow(thread, item, run, fail)),
  ]);
  root.hidden = !root.childElementCount;
}
