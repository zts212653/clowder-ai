import { randomUUID } from 'node:crypto';
import { changeNavigation, navigationSettings } from './navigation.mjs';
import { field, labels, modelSettings, pathId, reject, required } from './validation.mjs';

export function createBindings(sql, notify) {
  const { run, get, all } = sql;
  function saveProfile(teamId, memberId, input, prior = {}) {
    const profile = modelSettings(input, prior);
    if (input.kind !== undefined) profile.kind = field(input.kind, '品种');
    if (input.group !== undefined) profile.group = field(input.group, '成员组');
    if (input.avatar !== undefined) profile.avatar = field(input.avatar, '头像', 32);
    if (input.description !== undefined) profile.description = field(input.description, '角色描述', 4096);
    if (input.aliases !== undefined) {
      profile.aliases = [...new Set(labels(input.aliases, '名字标签').map(name => name.replace(/^@/, '')))];
      if (profile.aliases.some(alias => !alias || /[\s@]/.test(alias) || alias.toLowerCase() === 'all')) {
        reject(400, '名字标签不能含空白、@ 或保留名 all');
      }
    }
    run('INSERT OR REPLACE INTO member_profiles VALUES (?,?,?)', teamId, memberId, JSON.stringify(profile));
  }

  function bind(userId, teamId, memberId, input, active = 1) {
    const provider = pathId(input.provider);
    const carrier = pathId(input.carrier ?? 'auto');
    const accountId = required(input.accountId ?? 'native', '账号引用');
    run('INSERT OR IGNORE INTO carriers VALUES (?,?)', provider, carrier);
    run('INSERT OR IGNORE INTO accounts VALUES (?,?,?,?)', userId, provider, carrier, accountId);
    run(`INSERT INTO member_bindings VALUES (?,?,?,?,?,?,?)
      ON CONFLICT(teamId,memberId) DO UPDATE SET provider=excluded.provider,
        carrier=excluded.carrier,accountId=excluded.accountId,active=excluded.active`,
      teamId, memberId, userId, provider, carrier, accountId, active);
  }

  function addMember(userId, teamId, input) {
    const id = pathId(input?.id ?? randomUUID());
    const name = required(input?.name, '成员名称');
    if (get('SELECT 1 FROM members WHERE teamId=? AND id=? COLLATE NOCASE', teamId, id)) reject(400, '成员 ID 重复');
    run('INSERT INTO members(teamId,id,name) VALUES (?,?,?)', teamId, id, name);
    bind(userId, teamId, id, input);
    saveProfile(teamId, id, input);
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
    run('INSERT INTO thread_settings(threadId,settings,updatedAt) VALUES (?,?,?)',
      threadId, JSON.stringify(navigationSettings(input)), Date.now());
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

    if (type.startsWith('thread.') && type !== 'thread.unlink' && type !== 'thread.member') {
      return changeNavigation(sql, notify, createSpace, scope, input);
    }
    if (type === 'team.update' || type === 'project.update' || type === 'project.rules') {
      if (type === 'team.update') run('UPDATE teams SET name=? WHERE id=?', required(input.name, '团队名称'), teamId);
      if (type === 'project.update') run('UPDATE projects SET name=? WHERE id=?', required(input.name, '项目名称'), projectId);
      if (type === 'project.rules') {
        run('INSERT OR REPLACE INTO project_rules VALUES (?,?)', projectId, field(input.rules, '规则', 32_768));
      }
      notify(scope, type, type === 'project.rules' ? userId : undefined);
      return {};
    }

    // No implicit rebinding of already accepted work to a different account.
    const target = {
      'thread.member': ['h.id', threadId], 'team.disable': ['h.teamId', teamId], 'team.restore': ['h.teamId', teamId],
      'member.update': ['h.teamId', teamId], 'member.disable': ['h.teamId', teamId], 'member.restore': ['h.teamId', teamId],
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

    if (type === 'thread.member') return changeNavigation(sql, notify, createSpace, scope, input);
    if (type === 'team.restore') {
      if (!run('DELETE FROM disabled_teams WHERE teamId=?', teamId).changes) reject(409, '团队未停用');
      run('UPDATE teams SET active=1 WHERE id=?', teamId);
      affected.forEach(row => notify(row, type));
      return {};
    }

    if (type.startsWith('member.')) {
      let memberId;
      if (type === 'member.add') memberId = addMember(userId, teamId, input);
      else {
        memberId = required(input.memberId, '成员');
        const current = get(`SELECT b.*,p.profile FROM member_bindings b LEFT JOIN member_profiles p
          USING(teamId,memberId) WHERE b.teamId=? AND b.memberId=?`, teamId, memberId);
        if (!current) reject(404, '未找到成员');
        if (['member.unlink', 'member.disable', 'member.restore'].includes(type)) {
          run('UPDATE member_bindings SET active=? WHERE teamId=? AND memberId=?',
            Number(type === 'member.restore'), teamId, memberId);
        } else {
          if (input.name !== undefined) {
            run('UPDATE members SET name=? WHERE teamId=? AND id=?', required(input.name, '成员名称'), teamId, memberId);
          }
          if (type === 'member.update') bind(userId, teamId, memberId, { ...current, ...input }, current.active);
          else bind(userId, teamId, memberId, input);
          saveProfile(teamId, memberId, input, JSON.parse(current.profile ?? '{}'));
        }
      }
      affected.forEach(row => notify(row, type));
      return { memberId };
    }

    if (type === 'team.disable') run('INSERT INTO disabled_teams VALUES (?)', teamId);
    const table = { 'team.disable': 'teams', 'thread.unlink': 'threads', 'project.unlink': 'projects', 'team.unlink': 'teams', 'identity.unlink': 'identities' }[type];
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
