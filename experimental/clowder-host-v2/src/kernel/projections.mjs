import { projectTurns } from './history.mjs';
import { reject, required } from './validation.mjs';

const scopes = `SELECT h.id AS threadId,h.name,h.teamId,h.projectId,p.name AS projectName,t.userId,
    i.active AND t.active AND p.active AND h.active AS active, g.grantee
  FROM threads h JOIN projects p ON h.projectId=p.id JOIN teams t ON h.teamId=t.id
  JOIN identities i ON i.id=t.userId
  LEFT JOIN thread_grants g ON g.threadId=h.id AND g.grantee=?
    AND EXISTS (SELECT 1 FROM identities WHERE id=g.grantee AND active=1)`;

function role(team, userId) {
  if (team.userId !== userId) return team.active && team.grantee === userId ? 'reader' : null;
  return team.active ? 'owner' : 'archived';
}

export function createProjections({ get, all }, replayLimit) {
  function threadFor(userId, threadId, mode = 'read') {
    const team = get(scopes + ' WHERE h.id=?', userId, required(threadId, '线程'));
    if (!team) reject(404, '线程不存在');
    const access = role(team, userId);
    if (!access || (mode !== 'read' && access !== 'owner')) reject(403, '无权访问此线程');
    return team;
  }

  function members(teamId) {
    return all(`SELECT m.id,m.name,b.provider,b.carrier,b.accountId FROM members m
      JOIN member_bindings b ON b.teamId=m.teamId AND b.memberId=m.id
      WHERE m.teamId=? AND b.active=1 ORDER BY m.rowid`, teamId);
  }

  function snapshot(userId, id, mode) {
    const scope = threadFor(userId, id, mode);
    const { threadId, projectId, teamId, name } = scope;
    const own = userId === scope.userId;
    const roster = members(teamId);
    const history = all('SELECT * FROM messages WHERE threadId=? ORDER BY rowid', threadId);
    const messages = history.filter(row => row.role === 'assistant' || row.status === 'delivered')
      .map(row => own && row.role === 'user' ? { ...row, userId } : row);
    const turns = projectTurns(all('SELECT * FROM turns WHERE threadId=? ORDER BY rowid', threadId), history,
      all('SELECT m.turnId FROM queue q JOIN messages m ON m.id=q.sourceId WHERE m.threadId=?', threadId));
    const artifacts = all(`SELECT a.* FROM artifacts a JOIN messages m ON a.messageId=m.id
      WHERE m.threadId=? ORDER BY a.rowid`, threadId);
    return { id: threadId, threadId, projectId, teamId, name, role: role(scope, userId),
      members: own ? roster : roster.map(({ id, name }) => ({ id, name })), messages, turns, artifacts };
  }

  function search(userId, threadId, query) {
    const scope = threadFor(userId, threadId);
    return all(`SELECT * FROM messages WHERE threadId=? AND (role='assistant' OR status='delivered')
      AND instr(lower(text),lower(?))>0 ORDER BY rowid`, scope.threadId, required(query, '搜索词'));
  }

  const listTeams = userId => all(`SELECT id,name FROM teams WHERE userId=? AND active=1
    AND EXISTS (SELECT 1 FROM identities WHERE id=? AND active=1) ORDER BY rowid DESC`, userId, userId);
  const cursor = userId => get('SELECT COALESCE(max(id),0) AS n FROM events WHERE userId=?', userId).n;

  function projection(userId, threadId) {
    const visible = all(scopes + ' WHERE t.userId=? OR g.grantee=? ORDER BY p.rowid DESC,h.rowid DESC',
      userId, userId, userId).filter(row => role(row, userId));
    const projects = [...Map.groupBy(visible, row => row.projectId)].map(([id, rows]) => ({
      id, name: rows[0].projectName, teamId: rows[0].teamId,
      threads: rows.map(row => ({ id: row.threadId, name: row.name, role: role(row, userId) })),
    }));
    return { userId, cursor: cursor(userId), teams: listTeams(userId), projects,
      thread: threadId == null ? null : snapshot(userId, threadId) };
  }

  function eventsSince(userId, lastId = 0) {
    if (!Number.isSafeInteger(lastId) || lastId < 0) reject(400, '无效的事件游标');
    const head = cursor(userId);
    if (lastId === head) return [];
    // Recheck grants at replay time. Never reveal a revoked thread via outbox metadata.
    const rows = all(`SELECT e.id,e.userId,e.teamId,h.projectId,e.threadId,e.type FROM events e
      JOIN threads h ON h.id=e.threadId JOIN teams t ON t.id=e.teamId
      WHERE e.userId=? AND e.id>? AND (e.type='projection.reset' OR t.userId=e.userId
        OR EXISTS (SELECT 1 FROM thread_grants WHERE threadId=e.threadId AND grantee=e.userId))
      ORDER BY e.id DESC LIMIT ?`, userId, lastId, replayLimit + 1);
    if (lastId > head || rows.length > replayLimit) return [{ id: head, userId, type: 'projection.reset' }];
    return rows.reverse().map(event => event.type === 'projection.reset'
      ? { id: event.id, userId, type: event.type } : event);
  }

  return { threadFor, members, snapshot, search, listTeams, cursor, projection, eventsSince };
}
