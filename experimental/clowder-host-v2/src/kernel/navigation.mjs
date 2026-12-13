import { randomUUID } from 'node:crypto';
import { field, labels, modelSettings, reject, required } from './validation.mjs';

export function navigationSettings(input, previous = {}) {
  const settings = { ...previous };
  if (input.group !== undefined) settings.group = field(input.group, '分组');
  if (input.tags !== undefined) settings.tags = labels(input.tags, '标签');
  for (const key of ['pinned', 'following', 'archived']) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') reject(400, '无效的线程设置');
    settings[key] = input[key];
  }
  return settings;
}

export function changeNavigation({ get, run }, notify, createSpace, scope, input) {
  const { threadId, teamId, projectId, userId } = scope;
  const { type } = input;
  if (type === 'thread.propose') {
    const proposalId = randomUUID();
    run("INSERT INTO thread_proposals VALUES (?,?,?,'pending',NULL)", proposalId, threadId, required(input.name, '提议名称'));
    notify(scope, type, userId);
    return { proposalId };
  }
  if (['thread.accept', 'thread.reject', 'thread.withdraw'].includes(type)) {
    const proposalId = required(input.proposalId, '提议');
    const proposal = get('SELECT * FROM thread_proposals WHERE id=? AND threadId=?', proposalId, threadId);
    if (!proposal) reject(404, '未找到提议');
    const status = { 'thread.accept': 'accepted', 'thread.reject': 'rejected', 'thread.withdraw': 'withdrawn' }[type];
    if (proposal.status === status) return { proposalId, linkedThreadId: proposal.linkedThreadId };
    if (proposal.status !== 'pending') reject(409, '提议已处理');
    const linkedThreadId = status === 'accepted'
      ? createSpace(userId, { type: 'thread.create', projectId, name: proposal.name }).threadId : null;
    run('UPDATE thread_proposals SET status=?,linkedThreadId=? WHERE id=?', status, linkedThreadId, proposalId);
    notify(scope, type, userId);
    return { proposalId, linkedThreadId };
  }
  if (type === 'thread.member') {
    const memberId = required(input.memberId, '成员');
    if (!get('SELECT 1 FROM member_bindings WHERE teamId=? AND memberId=? AND active=1', teamId, memberId)) {
      reject(404, '未找到可用成员');
    }
    const prior = get('SELECT settings FROM thread_overrides WHERE threadId=? AND memberId=?', threadId, memberId);
    const override = modelSettings(input, JSON.parse(prior?.settings ?? '{}'));
    run('INSERT OR REPLACE INTO thread_overrides VALUES (?,?,?,?)', threadId, teamId, memberId, JSON.stringify(override));
    notify(scope, type, userId);
    return { memberId, override };
  }

  run('INSERT OR IGNORE INTO thread_settings(threadId,updatedAt) VALUES (?,?)', threadId, Date.now());
  if (type === 'thread.update') {
    const settings = navigationSettings(input, JSON.parse(scope.settings ?? '{}'));
    if (input.name !== undefined) run('UPDATE threads SET name=? WHERE id=?', required(input.name, '线程名称'), threadId);
    run('UPDATE thread_settings SET settings=? WHERE threadId=?', JSON.stringify(settings), threadId);
    notify(scope, type);
  } else if (type === 'thread.read') {
    const position = input.position ?? null;
    if (position !== null && (!Number.isSafeInteger(position) || position < 0)) reject(400, '无效阅读位置');
    if (input.markRead !== undefined && typeof input.markRead !== 'boolean') reject(400, '无效的已读设置');
    run(`UPDATE thread_settings SET position=COALESCE(?,position),
      readThrough=CASE WHEN ? THEN (SELECT count(*) FROM messages WHERE threadId=? AND role='assistant' AND status<>'running')
        ELSE readThrough END WHERE threadId=?`, position, Number(input.markRead !== false), threadId, threadId);
    notify(scope, type, userId);
  } else reject(400, '未知线程指令');
  return {};
}
