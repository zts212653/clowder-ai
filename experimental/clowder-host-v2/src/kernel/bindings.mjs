import { randomUUID } from 'node:crypto';
import { pathId, reject, required } from './validation.mjs';

export function createBindings({ run, get, all }, notify) {
  function bind(userId, teamId, memberId, input) {
    const provider = pathId(input.provider);
    const carrier = pathId(input.carrier ?? 'auto');
    const accountId = required(input.accountId ?? 'default', '账号引用');
    run('INSERT OR IGNORE INTO carriers VALUES (?,?)', provider, carrier);
    run('INSERT OR IGNORE INTO accounts VALUES (?,?,?,?)', userId, provider, carrier, accountId);
    run(`INSERT INTO member_bindings VALUES (?,?,?,?,?,?,1)
      ON CONFLICT(teamId,memberId) DO UPDATE SET provider=excluded.provider,
        carrier=excluded.carrier,accountId=excluded.accountId,active=1`,
      teamId, memberId, userId, provider, carrier, accountId);
  }

  function addMember(userId, teamId, input) {
    const id = pathId(input?.id ?? randomUUID());
    const name = required(input?.name, '成员名称');
    if (get('SELECT 1 FROM members WHERE teamId=? AND id=? COLLATE NOCASE', teamId, id)) reject(400, '成员 ID 重复');
    run('INSERT INTO members(teamId,id,name) VALUES (?,?,?)', teamId, id, name);
    bind(userId, teamId, id, input);
    return id;
  }

  function createSpace(userId, input, legacy) {
    const name = required(input.name, '名称');
    const createProject = input.type === 'project.create';
    let teamId;
    let projectId;
    if (createProject) {
      projectId = randomUUID();
      if (input.teamId !== undefined) {
        teamId = required(input.teamId, '团队');
        if (input.members != null) reject(400, '已有团队请单独调整成员');
        if (!get('SELECT 1 FROM teams WHERE id=? AND userId=? AND active=1', teamId, userId)) reject(403, '无权使用此团队');
      } else {
        teamId = randomUUID();
        if (!Array.isArray(input.members ?? [])) reject(400, '无效成员列表');
        run('INSERT OR IGNORE INTO identities(id) VALUES (?)', userId);
        run('INSERT INTO teams(id,userId,name) VALUES (?,?,?)', teamId, userId, required(input.teamName ?? name, '团队名称'));
        input.members?.forEach(member => addMember(userId, teamId, member));
      }
      run('INSERT INTO projects(id,teamId,name) VALUES (?,?,?)', projectId, teamId, name);
    } else {
      projectId = required(input.projectId, '项目');
      const project = get(`SELECT p.teamId FROM projects p JOIN teams t ON p.teamId=t.id
        WHERE p.id=? AND t.userId=? AND p.active=1 AND t.active=1`, projectId, userId);
      if (!project) reject(403, '无权使用此项目');
      teamId = project.teamId;
    }
    const threadId = legacy ? teamId : randomUUID();
    const threadName = createProject && !legacy ? required(input.threadName ?? '新对话', '线程名称') : name;
    run('INSERT INTO threads(id,projectId,teamId,name) VALUES (?,?,?,?)', threadId, projectId, teamId, threadName);
    const scope = { userId, teamId, projectId, threadId };
    notify(scope, legacy ? 'team.created' : createProject ? 'project.created' : 'thread.created');
    return { teamId, projectId, threadId };
  }

  function change(scope, input) {
    const { userId, teamId, projectId, threadId } = scope;
    const { type } = input;
    if (type === 'access.grant' || type === 'access.revoke') {
      const grantee = required(input.grantee, '被授权人');
      if (grantee === userId) reject(400, '不得更改所有者权限');
      if (type === 'access.grant') {
        if (input.role != null && input.role !== 'reader') reject(400, '仅允许授予只读访问');
        run('INSERT OR IGNORE INTO identities(id) VALUES (?)', grantee);
        if (!get('SELECT 1 FROM identities WHERE id=? AND active=1', grantee)) reject(403, '身份已解绑');
        run('INSERT OR IGNORE INTO thread_grants VALUES (?,?)', threadId, grantee);
      } else {
        const { changes } = run('DELETE FROM thread_grants WHERE threadId=? AND grantee=?', threadId, grantee);
        if (!changes) reject(404, '未找到授权');
        notify(scope, 'projection.reset', grantee);
      }
      notify(scope, type);
      return {};
    }

    // No implicit rebinding of already accepted work to a different account.
    const target = {
      'thread.unlink': ['h.id', threadId], 'project.unlink': ['h.projectId', projectId],
      'team.unlink': ['h.teamId', teamId], 'identity.unlink': ['t.userId', userId],
      'member.add': ['h.teamId', teamId], 'member.bind': ['h.teamId', teamId], 'member.unlink': ['h.teamId', teamId],
    };
    if (!Object.hasOwn(target, type)) reject(400, '未知指令');
    const [column, id] = target[type];
    const affected = all(`SELECT h.id AS threadId,h.projectId,h.teamId,t.userId
      FROM threads h JOIN teams t ON t.id=h.teamId WHERE ${column}=?`, id);
    if (type !== 'member.add' && affected.some(row => get(`SELECT 1 FROM messages m LEFT JOIN queue q ON q.sourceId=m.id
      WHERE m.threadId=? AND (m.status='running' OR q.sourceId IS NOT NULL)`, row.threadId))) reject(409, '请先停止相关线程中的工作');

    if (type.startsWith('member.')) {
      let memberId;
      if (type === 'member.add') memberId = addMember(userId, teamId, input);
      else {
        memberId = required(input.memberId, '成员');
        if (!get('SELECT 1 FROM members WHERE teamId=? AND id=?', teamId, memberId)) reject(404, '未找到成员');
        if (type === 'member.unlink') run('UPDATE member_bindings SET active=0 WHERE teamId=? AND memberId=?', teamId, memberId);
        else bind(userId, teamId, memberId, input);
      }
      affected.forEach(row => notify(row, type));
      return { memberId };
    }

    const table = { 'thread.unlink': 'threads', 'project.unlink': 'projects', 'team.unlink': 'teams', 'identity.unlink': 'identities' }[type];
    run(`UPDATE ${table} SET active=0 WHERE id=?`, id);
    if (type === 'identity.unlink') run('DELETE FROM thread_grants WHERE grantee=?', userId);
    affected.forEach(row => {
      const revoked = all('DELETE FROM thread_grants WHERE threadId=? RETURNING grantee', row.threadId);
      revoked.forEach(({ grantee }) => notify(row, 'projection.reset', grantee));
      notify(row, type);
    });
    return {};
  }

  return { createSpace, change };
}
