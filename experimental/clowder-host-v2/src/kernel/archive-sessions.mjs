import { randomUUID } from 'node:crypto';
import { assistantProse } from './assistant-prose.js';
import { reject, required } from './validation.mjs';

const identity = 'userId,teamId,projectId,threadId,memberId,provider,carrier,accountId';
const match = 'userId=? AND teamId=? AND projectId=? AND threadId=? AND memberId=? AND provider=? AND carrier=? AND accountId=?';

export function initSessions(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS archive_sessions (
      chainId TEXT PRIMARY KEY, userId TEXT NOT NULL, teamId TEXT NOT NULL, projectId TEXT NOT NULL,
      threadId TEXT NOT NULL, memberId TEXT NOT NULL, provider TEXT NOT NULL, carrier TEXT NOT NULL,
      accountId TEXT NOT NULL, sessionId TEXT NOT NULL, createdAt INTEGER NOT NULL,
      FOREIGN KEY(threadId,projectId,teamId) REFERENCES threads(id,projectId,teamId),
      FOREIGN KEY(teamId,memberId) REFERENCES members,
      FOREIGN KEY(userId,provider,carrier,accountId) REFERENCES accounts,
      UNIQUE(${identity},sessionId)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS archive_responses (
      messageId TEXT PRIMARY KEY REFERENCES messages, chainId TEXT NOT NULL REFERENCES archive_sessions
    ) STRICT;
    CREATE TABLE IF NOT EXISTS archive_imports (
      chainId TEXT PRIMARY KEY REFERENCES archive_sessions, messageIds TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS archive_summaries (
      summaryId TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads, source TEXT NOT NULL,
      target TEXT NOT NULL, sources TEXT NOT NULL, createdAt INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS archive_handoffs (
      handoffId TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads, source TEXT NOT NULL,
      target TEXT NOT NULL, sources TEXT NOT NULL, status TEXT NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO archive_sessions
      SELECT lower(hex(randomblob(16))),${identity},sessionId,CAST(unixepoch('subsec')*1000 AS INTEGER)
      FROM native_sessions;
  `);
}

function binding(scope, member) {
  return [scope.userId, scope.teamId, scope.projectId, scope.threadId, member.id,
    member.provider, member.carrier, member.accountId];
}

export function createSessions({ get, all, run, notify, members }) {
  function recordSession(messageId, key, sessionId) {
    const bound = get(`SELECT 1 FROM native_sessions n WHERE ${match} AND sessionId=?
      AND EXISTS(SELECT 1 FROM messages m WHERE m.id=? AND m.threadId=n.threadId AND m.memberId=n.memberId
        AND m.role='assistant' AND m.status='completed'
        AND NOT EXISTS (SELECT 1 FROM archive_private p WHERE p.turnId=m.turnId))`, ...key, sessionId, messageId);
    if (!bound) return;
    run('INSERT OR IGNORE INTO archive_sessions VALUES (?,?,?,?,?,?,?,?,?,?,?)', randomUUID(), ...key, sessionId, Date.now());
    run(`INSERT INTO archive_responses SELECT ?,chainId FROM archive_sessions WHERE ${match} AND sessionId=?`,
      messageId, ...key, sessionId);
  }

  function bindings(scope) {
    return new Map(members(scope.teamId, scope.threadId).filter(member => member.carrier !== 'mcp')
      .map(member => [member.id, JSON.stringify(binding(scope, member))]));
  }

  // Freeze the approved set of public sources, not a permanent copy of their text.
  // A withdrawn, edited or trashed source must disappear from future context.
  function sources(key, until = null) {
    const [,teamId,,threadId,memberId,provider,carrier,accountId] = JSON.parse(key);
    const rows = all(`SELECT m.id,COALESCE(a.revision,0) AS revision FROM messages m
      JOIN messages reply ON reply.turnId=m.turnId AND reply.memberId=? AND reply.status='completed'
      JOIN message_details d ON d.messageId=reply.id LEFT JOIN archive_marks a ON a.messageId=m.id
      WHERE m.teamId=? AND m.threadId=? AND (m.role='user' OR m.id=reply.id)
        AND (? IS NULL OR m.rowid<=(SELECT rowid FROM messages WHERE id=?))
        AND json_extract(d.body,'$.request.provider')=? AND json_extract(d.body,'$.request.carrier')=?
        AND json_extract(d.body,'$.request.accountId')=?
        AND NOT EXISTS(SELECT 1 FROM archive_private p WHERE p.turnId=m.turnId)
        AND NOT EXISTS(SELECT 1 FROM archive_hidden x WHERE x.messageId IN (m.id,reply.id))
      ORDER BY m.rowid DESC LIMIT 16`, memberId, teamId, threadId, until, until, provider, carrier, accountId);
    return rows.reverse();
  }

  function branch(scope, target, until, copies) {
    const targets = bindings(target);
    bindings(scope).forEach((key, id) => {
      const refs = sources(key, until).filter(row => copies.has(row.id))
        .map(row => ({ id: copies.get(row.id), revision: 0 }));
      if (!refs.length) return;
      const next = targets.get(id);
      run('INSERT INTO archive_summaries VALUES (?,?,?,?,?,?)', randomUUID(), target.threadId, next, next,
        JSON.stringify(refs), Date.now());
    });
  }

  function summary(sources) {
    const rows = all(`SELECT m.role,m.memberId,m.text FROM json_each(?) e
      JOIN messages m ON m.id=json_extract(e.value,'$.id') LEFT JOIN archive_marks a ON a.messageId=m.id
      WHERE COALESCE(a.revision,0)=json_extract(e.value,'$.revision')
        AND NOT EXISTS(SELECT 1 FROM archive_hidden x WHERE x.messageId=m.id)
        AND NOT EXISTS(SELECT 1 FROM archive_private p WHERE p.turnId=m.turnId)
      ORDER BY e.key`, sources);
    return rows.map(row => {
      const text = row.role === 'assistant' ? assistantProse(row.text) : row.text;
      // Match the original SQLite substr limit in Unicode code points.
      return (row.memberId || '用户') + ' · ' + text.match(/^.{0,220}/su)[0];
    }).join('\n');
  }

  function resumeContext(scope, member) {
    const key = binding(scope, member);
    if (get('SELECT 1 FROM native_sessions WHERE ' + match, ...key)) return;
    const row = get(`SELECT source,sources FROM archive_summaries WHERE target=? ORDER BY rowid DESC LIMIT 1`,
      JSON.stringify(key));
    if (!row || ![...bindings(scope).values()].includes(row.source)) return;
    return summary(row.sources) || undefined;
  }

  function snapshot(scope) {
    if (!scope.active) return { sessions: [], summaries: [], handoffs: [] };
    const active = bindings(scope);
    const sessions = all(`SELECT s.chainId,s.memberId,s.provider,s.carrier,s.createdAt,
        n.sessionId IS NOT NULL AS current,i.messageIds,
        lag(s.chainId) OVER (PARTITION BY s.memberId ORDER BY s.rowid) AS previousId
      FROM archive_sessions s JOIN member_bindings b USING(userId,teamId,memberId,provider,carrier,accountId)
      LEFT JOIN native_sessions n USING(${identity},sessionId) LEFT JOIN archive_imports i USING(chainId)
      WHERE b.active=1 AND s.threadId=? AND s.projectId=? AND s.userId=? ORDER BY s.rowid`,
    scope.threadId, scope.projectId, scope.userId).map(({ current, messageIds, ...entry }) => ({
      ...entry, current: Boolean(current), imported: messageIds != null,
      messageIds: messageIds == null ? [] : all(`SELECT value FROM json_each(?) i
        WHERE NOT EXISTS(SELECT 1 FROM archive_hidden x WHERE x.messageId=i.value)`, messageIds).map(row => row.value),
    }));
    const current = new Set(active.values());
    const visible = row => current.has(row.source) && current.has(row.target);
    const summaries = all('SELECT * FROM archive_summaries WHERE threadId=? ORDER BY rowid', scope.threadId)
      .filter(visible).map(row => ({ summaryId: row.summaryId, memberId: JSON.parse(row.target)[4],
        createdAt: row.createdAt, text: summary(row.sources) })).filter(row => row.text);
    const handoffs = all('SELECT * FROM archive_handoffs WHERE threadId=? ORDER BY rowid', scope.threadId)
      .filter(visible).map(row => ({ handoffId: row.handoffId, status: row.status,
        memberId: JSON.parse(row.source)[4], targetMemberId: JSON.parse(row.target)[4] }));
    return { sessions, summaries, handoffs };
  }

  function command(scope, input) {
    const { threadId, userId } = scope;
    const { type } = input;
    if (!['session.import','session.recover','session.compress','handoff.propose','handoff.approve','handoff.reject'].includes(type)) return;
    if (['sessionId','nativeSessionId','accountId','provider','carrier','path'].some(key => key in input)) {
      reject(403, '不可代填本机会话或账号');
    }
    const current = bindings(scope);
    const resolve = id => {
      const key = current.get(required(id, '成员'));
      if (!key) reject(403, '成员绑定不可用');
      return key;
    };
    if (get(`SELECT 1 FROM messages m LEFT JOIN queue q ON q.sourceId=m.id
      WHERE m.threadId=? AND (m.status='running' OR q.sourceId IS NOT NULL)`, threadId)) reject(409, '请先等待当前工作结束');

    let source, target, ids;
    const result = {};
    if (type === 'handoff.approve' || type === 'handoff.reject') {
      const handoffId = required(input.handoffId, '交接');
      const row = get('SELECT * FROM archive_handoffs WHERE handoffId=? AND threadId=?', handoffId, threadId);
      if (row?.status !== 'pending') reject(409, '交接不存在或已处理');
      if (resolve(JSON.parse(row.source)[4]) !== row.source || resolve(JSON.parse(row.target)[4]) !== row.target) {
        reject(403, '成员绑定已变更');
      }
      run('UPDATE archive_handoffs SET status=? WHERE handoffId=?', type === 'handoff.approve' ? 'approved' : 'rejected', handoffId);
      result.handoffId = handoffId;
      if (type === 'handoff.approve') ({ source, target, sources: ids } = row);
    } else if (type === 'handoff.propose' || type === 'session.compress') {
      source = resolve(input.memberId);
      const refs = sources(source);
      if (!refs.length) reject(409, '此成员尚无可交接的公开历史');
      ids = JSON.stringify(refs);
      if (type === 'handoff.propose') {
        const other = resolve(input.targetMemberId);
        if (other === source) reject(400, '请指定另一名成员');
        result.handoffId = randomUUID();
        run("INSERT INTO archive_handoffs VALUES (?,?,?,?,?,'pending')", result.handoffId, threadId, source, other, ids);
      } else target = source;
    } else {
      const key = JSON.parse(resolve(input.memberId));
      if (type === 'session.import') {
        const bound = get(`SELECT chainId FROM archive_sessions JOIN native_sessions USING(${identity},sessionId)
          WHERE ${match}`, ...key);
        if (!bound) reject(403, '未找到此成员的本机会话');
        const messages = all(`SELECT r.messageId FROM archive_responses r WHERE r.chainId=?
          AND NOT EXISTS(SELECT 1 FROM archive_hidden x WHERE x.messageId=r.messageId) ORDER BY r.rowid`, bound.chainId);
        run('INSERT OR REPLACE INTO archive_imports VALUES (?,?)', bound.chainId, JSON.stringify(messages.map(row => row.messageId)));
        result.chainId = bound.chainId;
      } else {
        const chainId = required(input.chainId, '会话链标识');
        const row = get('SELECT sessionId FROM archive_sessions WHERE chainId=? AND ' + match, chainId, ...key);
        if (!row) reject(403, '没有匹配此绑定的会话');
        run(`INSERT INTO native_sessions VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT DO UPDATE SET sessionId=excluded.sessionId`, ...key, row.sessionId);
        result.chainId = chainId;
      }
    }
    if (target) {
      if (!summary(ids)) reject(409, '历史来源已失效');
      result.summaryId = randomUUID();
      run('INSERT INTO archive_summaries VALUES (?,?,?,?,?,?)', result.summaryId, threadId, source, target, ids, Date.now());
      run('DELETE FROM native_sessions WHERE ' + match, ...JSON.parse(target));
    }
    notify(scope, type, userId);
    return result;
  }

  return { recordSession, resumeContext, command, snapshot, branch };
}
