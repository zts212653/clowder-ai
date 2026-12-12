import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { initialize } from './schema.mjs';
import { createBindings } from './bindings.mjs';
import { createProjections } from './projections.mjs';
import { htmlArtifacts } from './history.mjs';
import { fingerprint, reject, required } from './validation.mjs';

function relayPrompt(original, previous) {
  return original + '\n\n上一位成员的实际回答如下。请基于它完成接力任务。\n' + previous;
}

export function createKernel({ dbPath, invoke, timeoutMs = 180_000, replayLimit = 256 }) {
  const db = new DatabaseSync(dbPath);
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const get = (sql, ...args) => db.prepare(sql).get(...args);
  const all = (sql, ...args) => db.prepare(sql).all(...args).map(row => ({ ...row }));
  const bus = new EventEmitter();
  const jobs = new Map();
  try {
    // Keep an exclusive OS-backed lock on an empty sidecar only. Main WAL
    // remains observable by read-only diagnostics and a crash releases the lock.
    run('ATTACH DATABASE ? AS lease', dbPath === ':memory:' ? dbPath : dbPath + '.writer');
    db.exec(`PRAGMA lease.locking_mode=EXCLUSIVE; PRAGMA lease.journal_mode=MEMORY;
      PRAGMA main.journal_mode=WAL; PRAGMA main.synchronous=FULL;
      BEGIN EXCLUSIVE; COMMIT;`);
    initialize(db);
  } catch (error) {
    db.close();
    throw error;
  }

  const sql = { get, all, run };
  const { members, threadFor, snapshot, search, projection, listTeams, cursor, eventsSince } = createProjections(sql, replayLimit);
  const { createSpace, change } = createBindings(sql, notify);
  let outbox;

  function write(mutate) {
    db.exec('BEGIN IMMEDIATE');
    const committed = [];
    outbox = committed;
    let result;
    try {
      result = mutate();
      db.exec('COMMIT');
    } finally {
      outbox = undefined;
      if (db.isTransaction) db.exec('ROLLBACK');
    }
    committed.forEach(event => bus.emit('change', event));
    return result;
  }

  function notify({ teamId, projectId, threadId, userId: owner }, type, target) {
    const recipients = target ? [target] : [owner, ...all('SELECT grantee FROM thread_grants WHERE threadId=?', threadId)
      .map(row => row.grantee)];
    recipients.forEach(userId => {
      const { lastInsertRowid: id } = run('INSERT INTO events(teamId,threadId,userId,type) VALUES (?,?,?,?)',
        teamId, threadId, userId, type);
      outbox.push(type === 'projection.reset' ? { id, userId, type } : { id, userId, teamId, projectId, threadId, type });
    });
  }

  function commit(scope, type, mutate) {
    write(() => {
      mutate();
      notify(scope, type);
    });
  }

  function enqueue(scope, text, targets, relay, retryOf = null, retrySource = null) {
    const { threadId, teamId } = scope;
    const turnId = randomUUID();
    const messageId = randomUUID();
    run('INSERT INTO turns(id,teamId,threadId,targets,relay,retryOf) VALUES (?,?,?,?,?,?)',
      turnId, teamId, threadId, JSON.stringify(targets), Number(relay), retryOf);
    run(`INSERT INTO messages(id,teamId,threadId,turnId,timestamp,role,text,status,sourceId)
      VALUES (?,?,?,?,?,'user',?,?,?)`, messageId, teamId, threadId, turnId, Date.now(), text,
      targets.length ? 'queued' : 'delivered', retrySource);
    if (targets.length) run('INSERT INTO queue VALUES (?,?)', messageId, JSON.stringify(relay ? targets.slice(0, 1) : targets));
    notify(scope, targets.length ? 'turn.queued' : 'message.saved');
    return { turnId, messageId };
  }

  function mutate(scope, input) {
    const { teamId, threadId } = scope;
    if (input.type === 'turn.stop') {
      // D9: retain independent inputs that have never dispatched.
      run(`DELETE FROM queue WHERE sourceId IN (SELECT id FROM messages WHERE threadId=? AND status<>'queued')`, threadId);
      run(`UPDATE messages SET status='canceled',error='用户已停止' WHERE threadId=? AND status='running'`, threadId);
      notify(scope, 'turn.stopped');
      return {};
    }
    if (input.type !== 'message.send' && input.type !== 'turn.retry') return change(scope, input);
    const routes = members(teamId).filter(m => m.carrier !== 'mcp').map(m => m.id);
    if (input.type === 'message.send') {
      const text = required(input.text, '消息');
      const { targets = routes, relay = false } = input;
      if (!Array.isArray(targets) || new Set(targets).size !== targets.length || !targets.every(id => routes.includes(id)) ||
          typeof relay !== 'boolean' || (relay && !targets.length)) reject(400, '无效的投递目标');
      return enqueue(scope, text, targets, relay);
    }
    const turnId = required(input.turnId, '回合');
    const memberId = required(input.memberId, '成员');
    const original = get(`SELECT r.status,u.text,COALESCE(u.sourceId,r.sourceId) AS inputId FROM messages r
      JOIN messages u ON u.turnId=r.turnId AND u.role='user'
      WHERE r.threadId=? AND r.turnId=? AND r.memberId=?`, threadId, turnId, memberId);
    if (!routes.includes(memberId) || !original || !['failed', 'interrupted', 'timed_out', 'canceled'].includes(original.status) ||
        get('SELECT 1 FROM turns WHERE retryOf=? AND targets=?', turnId, JSON.stringify([memberId]))) {
      reject(409, '该投递不可再次重试');
    }
    return enqueue(scope, original.text, [memberId], false, turnId, original.inputId);
  }

  function command(userId, input, legacy = false) {
    const requestId = required(input?.requestId, '请求标识');
    const type = required(input.type, '操作');
    if (input.type !== type) reject(400, '无效操作');
    required(userId, '调用身份');
    if ((input.userId != null && input.userId !== userId) || input.sessionId != null || input.nativeSessionId != null ||
        input.sourceId != null || input.originTriggerMessageId != null || input.referenceThreadId != null ||
        (!legacy && Array.isArray(input.members) && input.members.some(m => m?.sessionId != null || m?.nativeSessionId != null))) {
      reject(403, '身份、会话或来源不可代填');
    }
    if (get('SELECT 1 FROM identities WHERE id=? AND active=0', userId)) reject(403, '身份已解绑');
    const hash = fingerprint(input);
    const previous = get('SELECT * FROM command_receipts WHERE userId=? AND requestId=?', userId, requestId);
    if (previous) {
      if (previous.fingerprint !== hash) reject(409, '请求标识已用于不同内容');
      const result = JSON.parse(previous.result);
      threadFor(userId, result.threadId, 'write');
      return result;
    }
    const create = type === 'project.create' || type === 'thread.create';
    const scope = create ? undefined : threadFor(userId, input.threadId, 'write');
    if (scope && ((input.projectId != null && input.projectId !== scope.projectId) ||
      (input.teamId != null && input.teamId !== scope.teamId))) reject(403, '线程与授权范围不匹配');

    if (input.expectedCursor !== undefined && input.expectedCursor !== cursor(userId)) reject(409, '视图已变化，请刷新');
    const result = write(() => {
      const ids = create ? createSpace(userId, input, legacy) : {
        teamId: scope.teamId, projectId: scope.projectId, threadId: scope.threadId, ...mutate(scope, input),
      };
      run('INSERT INTO command_receipts VALUES (?,?,?,?)', userId, requestId, hash, JSON.stringify(ids));
      return ids;
    });
    if (type === 'turn.stop') {
      [...jobs.values()].filter(job => job.threadId === scope.threadId).forEach(job => {
        jobs.delete(job.id);
        clearTimeout(job.timer);
        job.controller.abort();
      });
    }
    if (type === 'turn.stop' || result.turnId) drain(scope);
    return result;
  }

  // The old Spike transport treats its single default thread as the team ID.
  // All writes still use the same command transaction and receipt mechanism.
  function createTeam(userId, data) {
    if (!Array.isArray(data?.members) || !data.members.length) reject(400, '请添加成员');
    const { threadId } = command(userId, { type: 'project.create', requestId: randomUUID(),
      name: data.name, members: data.members }, true);
    return snapshot(userId, threadId);
  }

  function legacyWrite(userId, threadId, fields) {
    command(userId, { ...fields, threadId, requestId: randomUUID() });
    return snapshot(userId, threadId);
  }

  // The single writer hands off a target set in one SQLite transaction.
  // Busy siblings keep their original source and queue position.
  function drain(scope) {
    const { userId, teamId, projectId, threadId } = scope;
    const busy = new Set(all("SELECT memberId FROM messages WHERE threadId=? AND status='running'", threadId)
      .map(row => row.memberId));
    const pending = all(`SELECT q.*,m.turnId,s.text AS previous,s.role,t.userId,
        u.id AS originTriggerMessageId,u.text,v.relay,v.targets AS intent
      FROM queue q JOIN messages m ON m.id=q.sourceId JOIN teams t ON t.id=m.teamId
      JOIN messages s ON s.id=CASE WHEN m.role='user' THEN COALESCE(m.sourceId,m.id) ELSE m.id END
      JOIN messages u ON u.turnId=s.turnId AND u.role='user' JOIN turns v ON v.id=m.turnId
      WHERE m.threadId=? ORDER BY q.rowid`, threadId);
    if (!pending.length) return;
    const roster = new Map(members(teamId).map(member => [member.id, member]));
    pending.forEach(row => {
      const targets = JSON.parse(row.targets);
      const ready = targets.filter(id => !busy.has(id));
      if (!ready.length) return;
      const remaining = targets.filter(id => busy.has(id));
      const attempts = ready.map(memberId => {
        busy.add(memberId);
        const member = roster.get(memberId);
        const key = [userId, teamId, projectId, threadId, member.id, member.provider, member.carrier, member.accountId];
        const binding = get(`SELECT sessionId FROM native_sessions WHERE userId=? AND teamId=? AND projectId=?
          AND threadId=? AND memberId=? AND provider=? AND carrier=? AND accountId=?`, ...key);
        return { member, key, sessionId: binding?.sessionId, id: randomUUID(), scope };
      });
      commit(scope, 'turn.dispatched', () => {
        run("UPDATE messages SET status='delivered' WHERE id=? AND role='user'", row.sourceId);
        attempts.forEach(({ id, member }) => run(`INSERT INTO messages
          (id,teamId,threadId,turnId,timestamp,role,memberId,sourceId,text,status)
          VALUES (?,?,?,?,?,'assistant',?,?,'','running')`, id, teamId, threadId, row.turnId, Date.now(), member.id, row.sourceId));
        if (remaining.length) run('UPDATE queue SET targets=? WHERE sourceId=?', JSON.stringify(remaining), row.sourceId);
        else run('DELETE FROM queue WHERE sourceId=?', row.sourceId);
      });
      attempts.forEach(attempt => launch(row, attempt));
    });
  }

  function launch(row, { id, scope, member, key, sessionId }) {
    const { teamId, projectId, threadId } = scope;
    const controller = new AbortController();
    const { userId, turnId, originTriggerMessageId } = row;
    const text = row.role === 'user' ? row.text : relayPrompt(row.text, row.previous);
    const order = JSON.parse(row.intent);
    const next = row.relay && order[order.indexOf(member.id) + 1];
    const timer = setTimeout(() => settle('timed_out', '回复超时'), timeoutMs);
    jobs.set(id, { id, threadId, controller, timer });

    function settle(status, error, result) {
      if (!jobs.delete(id)) return;
      clearTimeout(timer);
      commit(scope, 'response.' + status, () => {
        run('UPDATE messages SET status=?,error=?,text=COALESCE(?,text) WHERE id=?', status, error, result?.text ?? null, id);
        if (!result) return;
        if (result.sessionId) run(`INSERT INTO native_sessions VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT DO UPDATE SET sessionId=excluded.sessionId`, ...key, result.sessionId);
        result.artifacts.forEach(item => run('INSERT INTO artifacts VALUES (?,?,?,?)', randomUUID(), id, item.title, item.html));
        if (next) run('INSERT INTO queue VALUES (?,?)', id, JSON.stringify([next]));
      });
      if (status === 'timed_out') controller.abort();
      drain(scope);
    }

    let partial = '';
    function onDelta(chunk) {
      if (!jobs.has(id) || typeof chunk !== 'string' || !chunk) return;
      partial += chunk;
      commit(scope, 'response.delta', () => run('UPDATE messages SET text=? WHERE id=?', partial, id));
    }

    async function execute() {
      const result = await invoke({ userId, teamId, projectId, threadId, turnId, member, sessionId, text,
        originTriggerMessageId, signal: controller.signal, onDelta });
      if (!jobs.has(id)) return;
      const answer = required(result?.text || partial, '回复');
      const artifacts = result?.artifacts?.length ? result.artifacts : htmlArtifacts(answer);
      if (!Array.isArray(artifacts) || !artifacts.every(a => typeof a?.title === 'string' && typeof a.html === 'string')) {
        throw new Error('无效的作品');
      }
      return { text: answer, artifacts, sessionId: result?.sessionId ? required(result.sessionId, '会话') : null };
    }
    execute().then(result => settle('completed', null, result),
      error => settle('failed', error?.message || String(error)));
  }

  // Recovery retires interrupted attempts and replays unclaimed inputs only.
  const affected = condition => all(`SELECT DISTINCT m.threadId,t.userId
    FROM messages m JOIN teams t ON t.id=m.teamId WHERE ${condition}`)
    .map(({ userId, threadId }) => threadFor(userId, threadId, 'write'));
  affected("m.status='running'").forEach(scope => {
    commit(scope, 'turn.interrupted', () => {
      run("UPDATE messages SET status='interrupted',error='Host 已重启，回复中断' WHERE threadId=? AND status='running'", scope.threadId);
    });
  });

  queueMicrotask(() => {
    if (db.isOpen) affected('m.id IN (SELECT sourceId FROM queue)').forEach(drain);
  });

  return {
    createTeam, snapshot, search, projection, listTeams, eventsSince,
    command: (userId, input) => command(userId, input),
    send(userId, threadId, input) {
      if (Array.isArray(input?.targets) && !input.targets.length) reject(400, '无效的投递目标');
      return legacyWrite(userId, threadId, { type: 'message.send', text: input?.text, targets: input?.targets, relay: input?.relay });
    },
    stop: (userId, threadId) => legacyWrite(userId, threadId, { type: 'turn.stop' }),
    retry: (userId, threadId, turnId, memberId) => legacyWrite(userId, threadId, { type: 'turn.retry', turnId, memberId }),
    onEvent(listener) {
      bus.on('change', listener);
      return () => bus.off('change', listener);
    },
    diagnostics: () => ({
      journalMode: get('PRAGMA main.journal_mode').journal_mode,
      sqliteVersion: get('SELECT sqlite_version() AS version').version,
      integrity: get('PRAGMA main.integrity_check').integrity_check,
    }),
    close() {
      const active = [...jobs.values()];
      jobs.clear();
      active.forEach(job => {
        clearTimeout(job.timer);
        job.controller.abort();
      });
      bus.removeAllListeners();
      db.close();
    },
  };
}
