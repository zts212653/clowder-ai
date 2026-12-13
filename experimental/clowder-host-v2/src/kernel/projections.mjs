import { excerpt, statusBoard } from './progress-projections.mjs';
import { projectTurns } from './history.mjs';
import { reject, required } from './validation.mjs';

const scopes = `SELECT h.id AS threadId,h.name,h.teamId,h.projectId,p.name AS projectName,t.userId,t.name AS teamName,
    d.teamId IS NOT NULL AS disabled, s.settings,s.position,s.readThrough,s.updatedAt,
    i.active AND t.active AND p.active AND h.active AS active, g.grantee
  FROM threads h JOIN projects p ON h.projectId=p.id JOIN teams t ON h.teamId=t.id
  JOIN identities i ON i.id=t.userId
  LEFT JOIN disabled_teams d ON d.teamId=t.id
  LEFT JOIN thread_settings s ON s.threadId=h.id
  LEFT JOIN thread_grants g ON g.threadId=h.id AND g.grantee=?
    AND EXISTS (SELECT 1 FROM identities WHERE id=g.grantee AND active=1)`;

const visible = 'NOT EXISTS (SELECT 1 FROM archive_hidden hide WHERE hide.messageId=m.id)';
const sharedOnly = 'NOT EXISTS (SELECT 1 FROM archive_private priv WHERE priv.turnId=m.turnId)';

function role(team, userId) {
  if (team.userId !== userId) return team.active && team.grantee === userId ? 'reader' : null;
  return team.active ? 'owner' : 'archived';
}

export function createProjections({ get, all }, replayLimit, extensions) {
  function threadFor(userId, threadId, mode = 'read') {
    const team = get(scopes + ' WHERE h.id=?', userId, required(threadId, '线程'));
    if (!team) reject(404, '线程不存在');
    const access = role(team, userId);
    const restoring = mode === 'restore' && team.disabled && team.userId === userId;
    if (!access || (mode !== 'read' && access !== 'owner' && !restoring)) reject(403, '无权访问此线程');
    return team;
  }

  function members(teamId, threadId = null, includeDisabled = false) {
    return all(`SELECT m.id,m.name,b.provider,b.carrier,b.accountId,b.active,p.profile,o.settings
      FROM members m JOIN member_bindings b ON b.teamId=m.teamId AND b.memberId=m.id
      LEFT JOIN member_profiles p ON p.teamId=m.teamId AND p.memberId=m.id
      LEFT JOIN thread_overrides o ON o.teamId=m.teamId AND o.memberId=m.id AND o.threadId=?
      WHERE m.teamId=? AND (b.active=1 OR ?) ORDER BY m.rowid`, threadId, teamId, Number(includeDisabled))
      .map(({ active, profile, settings, ...member }) => {
        const override = JSON.parse(settings ?? '{}');
        return { ...member, active: Boolean(active), aliases: [], kind: '', group: '', description: '',
          model: null, effort: null, ...JSON.parse(profile ?? '{}'), ...override, override };
      });
  }

  function navigation(row, userId) {
    const summary = { id: row.threadId, name: row.name, role: role(row, userId) };
    if (row.userId !== userId) return summary;
    const latest = get(`SELECT id,role,turnId,timestamp,status,substr(text,1,120) AS preview FROM messages m
      WHERE threadId=? AND ${visible} AND ${sharedOnly} AND (role='assistant' OR status='delivered') ORDER BY rowid DESC LIMIT 1`, row.threadId);
    if (latest?.role==='assistant' && latest.preview.includes('<')) {
      const {text}=get('SELECT text FROM messages WHERE id=?',latest.id);
      const response=extensions.council.response(row,latest.turnId,latest.id);
      latest.preview=excerpt(text,response,latest.status!=='completed').match(/^.{0,120}/su)[0];
    }
    // Count terminal responses so a long-running sibling that finishes after
    // a later one has been read is still shown as unread.
    const settled = get(`SELECT count(*) AS n FROM messages WHERE threadId=? AND role='assistant' AND status<>'running'`,
      row.threadId).n;
    const unread = Math.max(0, settled - (row.readThrough ?? 0));
    return { ...summary, group: '', tags: [], pinned: false, following: false, archived: false,
      ...JSON.parse(row.settings ?? '{}'), position: row.position ?? 0, unread,
      updatedAt: Math.max(row.updatedAt ?? 0, latest?.timestamp ?? 0), preview: latest?.preview ?? '', ...(latest && { previewRole: latest.role, previewStatus: latest.status }) };
  }

  function snapshot(userId, id, mode, publicOnly=false) {
    const scope = threadFor(userId, id, mode);
    const { threadId, projectId, teamId, name } = scope;
    const own = userId === scope.userId && !publicOnly;
    const {archive,council} = extensions;
    const active = members(teamId, threadId);
    const history = all(`SELECT m.* FROM messages m WHERE m.threadId=? AND ${visible}
      AND ${own?'1':sharedOnly} ORDER BY m.rowid`, threadId);
    // Cancellation reasons can contain an owner's handover note or private queue intent.
    if(!own) for(const row of history) if(row.status==='canceled')row.error='已停止';
    const ids = new Set(history.map(m=>m.id));
    const visibleTurns = new Set(history.filter(m=>m.role==='user' && (own||m.status==='delivered')).map(m=>m.turnId));
    const details = new Map(all(`SELECT d.messageId,d.body FROM message_details d JOIN messages m
      ON m.id=d.messageId WHERE m.threadId=?`, threadId).map(row => [row.messageId, JSON.parse(row.body)]));
    const traces = own ? Map.groupBy(all(`SELECT e.messageId,e.seq,e.body FROM message_events e
      JOIN messages m ON m.id=e.messageId WHERE m.threadId=? ORDER BY e.seq`, threadId), event => event.messageId) : new Map();
    const rows = history.filter(row => row.role === 'assistant' || row.status === 'delivered').map(row => {
      const info = details.get(row.id) ?? {};
      if (!own) return { ...row, ...(info.memberName && {memberName:info.memberName}),
        ...(publicOnly && userId===scope.userId && row.role==='user' && {userId:scope.userId}) };
      if (row.role === 'user') return { ...row, userId, ...info };
      const events = (traces.get(row.id) ?? []).map(({ seq, body }) => ({ seq, ...JSON.parse(body) }));
      const { model = null, modelSource = 'unknown' } = events.findLast(event => event.model) ?? {};
      const usage = events.reduce((current, event) => Object.assign(current, event.usage), {});
      return { ...row, ...info, model, modelSource, usage, events };
    });
    const messages = archive.annotate(scope,rows,own);
    if (!own && !publicOnly) {
      // Only annotate visible, completed public replies. Do not expose a task, action controls or owner notes.
      const sharedReplies = new Map(messages.filter(m=>m.role==='assistant' && m.status==='completed').map(m=>[m.id,m]));
      for (const task of council.snapshot(scope).tasks) for (const event of task.history) {
        const reply = sharedReplies.get(event.responseId);
        if (reply && event.type==='response' && event.status==='completed') {
          const {type,status,stage,action,text} = event;
          reply.outcome = {type,status,stage,...(action && {action,text})};
        }
      }
    }
    const turns = projectTurns(all('SELECT * FROM turns WHERE threadId=? ORDER BY rowid', threadId)
      .filter(t=>visibleTurns.has(t.id)), history,
      all('SELECT m.turnId FROM queue q JOIN messages m ON m.id=q.sourceId WHERE m.threadId=?', threadId));
    const artifacts = all(`SELECT a.* FROM artifacts a JOIN messages m ON a.messageId=m.id
      WHERE m.threadId=? ORDER BY a.rowid`, threadId).filter(a=>ids.has(a.messageId));
    const shared = { id: threadId, threadId, projectId, teamId, name, role: role(scope, userId), messages, turns, artifacts };
    if (!own) return { ...shared, members: publicOnly && userId===scope.userId ? active : active.map(({ id, name }) => ({ id, name })) };
    const roster = members(teamId, null, true);
    const overrides = Object.fromEntries(active.filter(member => Object.keys(member.override).length)
      .map(member => [member.id, member.override]));
    const proposals = all('SELECT id,name,status,linkedThreadId FROM thread_proposals WHERE threadId=? ORDER BY rowid', threadId);
    const related = all(`SELECT t.id,t.name FROM thread_proposals p JOIN threads t
      ON t.id=CASE WHEN p.threadId=? THEN p.linkedThreadId ELSE p.threadId END
      WHERE p.status='accepted' AND (p.threadId=? OR p.linkedThreadId=?)`, threadId, threadId, threadId);
    const draft = JSON.parse(get('SELECT body FROM drafts WHERE threadId=?', threadId)?.body ?? 'null');
    const rules = get('SELECT rules FROM project_rules WHERE projectId=?', projectId)?.rules ?? '';
    const responsibility=council.snapshot(scope);
    const last=messages.at(-1);
    const lead=last?.role==='assistant' && !last.privateTo && responsibility.tasks.some(t=>
      t.kind==='discussion' && t.status==='completed' && t.stage==='summary' && t.sourceId===last.id && t.leaderId===last.memberId)
      && active.find(m=>m.id===last.memberId);
    // Keep editable overrides separate from the account defaults used on dispatch.
    const resolved=lead && extensions.resolveMember(userId,lead);
    return { ...shared,...archive.snapshot(scope),council:responsibility,
      ...(resolved && { followUpBinding:{ memberId:lead.id, summaryId:last.id, model:resolved.model, effort:resolved.effort } }),
      ...statusBoard({get,all},scope,messages,responsibility,turn=>council.owns(turn)), ...navigation(scope, userId), teamName: scope.teamName, teamActive: !scope.disabled,
      members: active, roster, overrides, draft, rules, proposals, related };
  }

  function search(userId, threadId, query) {
    const scope = threadFor(userId, threadId);
    return all(`SELECT * FROM messages m WHERE threadId=? AND ${visible} AND ${userId===scope.userId?'1':sharedOnly} AND (role='assistant' OR status='delivered')
      AND instr(lower(text),lower(?))>0 ORDER BY rowid`, scope.threadId, required(query, '搜索词'));
  }

  const listTeams = userId => all(`SELECT id,name FROM teams WHERE userId=? AND active=1
    AND EXISTS (SELECT 1 FROM identities WHERE id=? AND active=1) ORDER BY rowid DESC`, userId, userId);
  const cursor = userId => get('SELECT COALESCE(max(id),0) AS n FROM events WHERE userId=?', userId).n;

  function projection(userId, threadId, delegated=false, restrictedThread) {
    const visible = all(scopes + ' WHERE t.userId=? OR g.grantee=? ORDER BY p.rowid DESC,h.rowid DESC',
      userId, userId, userId).filter(row => (!restrictedThread || row.threadId===restrictedThread) && role(row, userId));
    const projects = [...Map.groupBy(visible, row => row.projectId)].map(([id, rows]) => ({
      id, name: rows[0].projectName, teamId: rows[0].teamId,
      threads: rows.map(row => delegated ? {id:row.threadId,name:row.name,role:role(row,userId)} : navigation(row, userId)),
    }));
    return { userId, cursor: cursor(userId), teams: listTeams(userId).filter(t=>!restrictedThread || t.id===visible[0]?.teamId), projects,
      ...(!delegated&&{inbox:extensions.council.inbox(userId)}),
      thread: threadId == null ? null : snapshot(userId, threadId, undefined, delegated) };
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
