import { randomUUID } from 'node:crypto';
import { reject, required } from './validation.mjs';

export function initCouncil(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS council_tasks (
      id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads, dueAt INTEGER, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS task_thread ON council_tasks(threadId);
    CREATE INDEX IF NOT EXISTS task_deadline ON council_tasks(dueAt) WHERE dueAt IS NOT NULL;
    CREATE TABLE IF NOT EXISTS council_turns (
      turnId TEXT PRIMARY KEY REFERENCES turns, taskId TEXT NOT NULL REFERENCES council_tasks
    ) STRICT;
    CREATE TABLE IF NOT EXISTS council_cards (
      id TEXT PRIMARY KEY, taskId TEXT NOT NULL REFERENCES council_tasks, body TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS card_task ON council_cards(taskId);
    CREATE TABLE IF NOT EXISTS council_inbox (
      id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads, userId TEXT NOT NULL REFERENCES identities,
      taskId TEXT REFERENCES council_tasks, approvalId TEXT REFERENCES council_cards, sourceId TEXT REFERENCES messages,
      type TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, readAt INTEGER, pending INTEGER NOT NULL, silent INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS user_inbox ON council_inbox(userId);
    CREATE INDEX IF NOT EXISTS task_inbox ON council_inbox(taskId) WHERE pending=1;
    CREATE TABLE IF NOT EXISTS council_mutes (
      userId TEXT REFERENCES identities, threadId TEXT REFERENCES threads, PRIMARY KEY(userId,threadId)
    ) STRICT;
  `);
}

// Display and dispatch the same successor after a manual takeover.
export function workflowResume(task) {
  return task.ownerType === 'user' ? {stage:'design', ownerId:task.roles.design} : {stage:task.stage, ownerId:task.ownerId};
}

export function actions(task) {
  if (task.status === 'completed' || task.sourceChanged) return [];
  if (task.status === 'stopped') return ['task.takeover'];
  const operations = ['task.stop'];
  if (task.ownerType === 'member' || task.status !== 'active') operations.push('task.takeover');
  if (task.status === 'waiting') operations.push('task.resume','task.signal');
  if (['active','blocked'].includes(task.status)) {
    if (task.kind === 'task') {
      operations.push('task.transfer');
      if (task.stack.length) operations.push('task.return');
      if (task.status === 'active') operations.push('task.complete');
      if (task.ownerType === 'member') operations.push('task.wait','approval.request','task.delegate');
    }
    if (task.ownerType === 'member') operations.push(task.status === 'blocked' ? 'task.resume' : 'task.run');
    else if (task.kind !== 'task') operations.push('task.resume');
  }
  return operations;
}

const decode = row => row && JSON.parse(row.body);
// A withdrawn or trashed source hides its derived cards, controls and reminders
// as a unit. Active tasks keep their inputs locked by the archive.
const visible = `NOT EXISTS (SELECT 1 FROM council_turns u JOIN messages m ON m.turnId=u.turnId
  JOIN archive_hidden x ON x.messageId=m.id WHERE u.taskId=t.id)`;

// Every task turn starts with a fresh message. A later edit to any of those
// inputs invalidates the stopped task even if the original text is restored.
const taskRows = `SELECT t.body, EXISTS (SELECT 1 FROM council_turns u JOIN messages m ON m.turnId=u.turnId
  JOIN archive_marks a ON a.messageId=m.id WHERE u.taskId=t.id AND a.revision>0) AS edited
  FROM council_tasks t WHERE t.threadId=? AND ${visible}`;
function readTask(row) {
  const task = decode(row);
  if (row?.edited && task.status === 'stopped') {
    task.sourceChanged = true;
    task.waitingFor = '任务来源已编辑，请根据当前内容另开任务';
  }
  return task;
}

export function createLedger({ get, all, run, notify, now }) {
  const tasks = (threadId) => all(`${taskRows} ORDER BY t.rowid DESC`,threadId).map(readTask);
  const current = (scope, taskId) => {
    const task = readTask(get(`${taskRows} AND t.id=?`,scope.threadId,required(taskId,'责任标识')));
    if (!task) reject(404,'责任不存在');
    if (task.sourceChanged) reject(409,task.waitingFor);
    return task;
  };
  const byTurn = (scope, turnId) => decode(get('SELECT t.body FROM council_turns u JOIN council_tasks t ON t.id=u.taskId ' +
    'WHERE t.threadId=? AND u.turnId=?', scope.threadId, turnId));
  function isCurrentSummary(scope,turnId,id) {
    const row=get(`${taskRows} AND t.id=(SELECT taskId FROM council_turns WHERE turnId=?)`,scope.threadId,turnId);
    if(!row || row.edited)return false;
    const task=decode(row);
    return task.kind==='discussion' && task.status==='completed' && task.stage==='summary' && task.sourceId===id;
  }
  const owns = turnId => Boolean(get('SELECT 1 FROM council_turns WHERE turnId=?', turnId));
  const muted = ({ userId, threadId }) => Boolean(get('SELECT 1 FROM council_mutes WHERE userId=? AND threadId=?',userId,threadId));
  function card(scope, approvalId) {
    const data = decode(get('SELECT a.body FROM council_cards a JOIN council_tasks t ON t.id=a.taskId ' +
      'WHERE t.threadId=? AND a.id=?', scope.threadId, required(approvalId,'审批标识')));
    if (!data) reject(404,'审批不存在');
    return data;
  }
  function storeCard(data) {
    run('INSERT INTO council_cards VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body',
      data.id, data.taskId, JSON.stringify(data));
  }
  function save(scope, task) {
    ++task.revision;
    task.previousId = task.stack.at(-1)?.id ?? null;
    run('INSERT INTO council_tasks VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body,dueAt=excluded.dueAt',
      task.id, scope.threadId, task.dueAt, JSON.stringify(task));
    if (task.turnId) run('INSERT OR IGNORE INTO council_turns VALUES (?,?)', task.turnId, task.id);
    run('UPDATE council_inbox SET pending=0,readAt=coalesce(readAt,?) WHERE taskId=? AND pending=1',now(), task.id);
    notify(scope, 'council.changed', scope.userId);
  }
  function post(scope, type, text, task, sourceId = task?.sourceId, approvalId = task?.approvalId, pending = false) {
    run('INSERT INTO council_inbox VALUES (?,?,?,?,?,?,?,?,?,NULL,?,?)', randomUUID(), scope.threadId,
      scope.userId, task?.id ?? null, approvalId ?? null, sourceId ?? null, type, text, now(),
      Number(pending), Number(muted(scope)));
    notify(scope, 'inbox.changed', scope.userId);
  }
  function inform(scope, type, text, turnId) {
    const source = turnId && get('SELECT id FROM messages WHERE threadId=? AND turnId=? ORDER BY rowid DESC LIMIT 1',
      scope.threadId,turnId);
    if (turnId && !source) return;
    if (source && get('SELECT 1 FROM council_inbox WHERE userId=? AND type=? AND sourceId=?',scope.userId,type,source.id)) return;
    post(scope,type,text,null,source?.id);
  }
  function inboxCommand(scope, input) {
    const { userId, threadId } = scope;
    if (input.type === 'inbox.mute') {
      if (typeof input.muted !== 'boolean') reject(400,'静音设置无效');
      if (input.muted) run('INSERT OR IGNORE INTO council_mutes VALUES (?,?)',userId,threadId);
      else run('DELETE FROM council_mutes WHERE userId=? AND threadId=?',userId,threadId);
    } else {
      if (!run('UPDATE council_inbox SET readAt=coalesce(readAt,?) WHERE userId=? AND threadId=? AND id=?',
        now(),userId,threadId,required(input.itemId,'通知标识')).changes) reject(404,'通知不存在');
    }
    notify(scope,'inbox.changed',userId);
    return {};
  }
  function inbox(userId) {
    const items = all('SELECT n.*,h.name AS threadName,m.threadId IS NOT NULL AS muted,c.body,json_extract(a.body,\'$.status\') AS approvalStatus FROM council_inbox n ' +
      'JOIN threads h ON h.id=n.threadId JOIN projects p ON p.id=h.projectId JOIN teams t ON t.id=h.teamId ' +
      'JOIN identities i ON i.id=n.userId LEFT JOIN council_mutes m ON m.userId=n.userId AND m.threadId=n.threadId ' +
      'LEFT JOIN council_tasks c ON c.id=n.taskId AND n.pending=1 ' +
      'LEFT JOIN council_cards a ON a.id=n.approvalId ' +
      `WHERE n.userId=? AND t.userId=n.userId AND h.active AND p.active AND t.active AND i.active
        AND NOT EXISTS (SELECT 1 FROM archive_hidden x WHERE x.messageId=n.sourceId)
        AND (n.taskId IS NULL OR EXISTS(SELECT 1 FROM council_tasks t WHERE t.id=n.taskId AND ${visible}))
        ORDER BY n.rowid DESC`, userId)
      .map(({ body, pending, readAt, muted, silent, ...item }) => {
        const task = body && JSON.parse(body);
        const takeoverRevision = task && actions(task).includes('task.takeover') ? task.revision : null;
        return { ...item, pending: Boolean(pending), read: readAt !== null, muted: Boolean(muted), silent: Boolean(silent), takeoverRevision };
      });
    return { items, unread: items.filter(i => !i.read && !i.muted && !i.silent).length, pending: items.filter(i => i.pending).length };
  }
  function snapshot(scope) {
    const approvals = all('SELECT a.body FROM council_cards a JOIN council_tasks t ON a.taskId=t.id ' +
      `WHERE t.threadId=? AND ${visible} ORDER BY a.rowid DESC`,scope.threadId).map(decode);
    return { tasks: tasks(scope.threadId).map(task => {
      const { stack, requests, ...publicTask } = task;
      const allowed = actions(task);
      const resumePlan = task.roles && allowed.includes('task.resume') ? workflowResume(task) : undefined;
      return { ...publicTask, actions: allowed, ...(resumePlan && { resumePlan }) };
    }), approvals, muted: muted(scope) };
  }
  return { current, tasks, byTurn, isCurrentSummary, owns, card, storeCard, save, post, inform, inboxCommand, inbox, snapshot };
}
