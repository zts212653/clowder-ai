import { createSelection } from './archive-selection.mjs';
import { createSessions, initSessions } from './archive-sessions.mjs';
import { field, labels, reject, required } from './validation.mjs';

export function initArchive(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS archive_private (
        turnId TEXT PRIMARY KEY REFERENCES turns, memberId TEXT NOT NULL,
        provider TEXT NOT NULL, carrier TEXT NOT NULL, accountId TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS archive_marks (
        messageId TEXT PRIMARY KEY REFERENCES messages, tags TEXT NOT NULL DEFAULT '[]',
        editedAt INTEGER, revision INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'visible' CHECK(state IN ('visible','withdrawn','trash'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS archive_origins (
        copyId TEXT NOT NULL REFERENCES messages, sourceId TEXT NOT NULL REFERENCES messages,
        revision INTEGER NOT NULL, selector TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS archive_sources ON archive_origins(sourceId);
      CREATE INDEX IF NOT EXISTS archive_copies ON archive_origins(copyId);
      CREATE INDEX IF NOT EXISTS archive_turn_messages ON messages(turnId);
      CREATE TABLE IF NOT EXISTS archive_branches (
        parentId TEXT NOT NULL REFERENCES threads, branchId TEXT PRIMARY KEY REFERENCES threads,
        messageId TEXT NOT NULL REFERENCES messages
      ) STRICT;

      CREATE VIEW IF NOT EXISTS archive_edges AS
        SELECT sourceId,id AS copyId FROM messages WHERE sourceId IS NOT NULL
        UNION ALL SELECT sourceId,copyId FROM archive_origins;
      CREATE VIEW IF NOT EXISTS archive_hidden AS
        WITH RECURSIVE hidden(messageId) AS (
          SELECT messageId FROM archive_marks WHERE state<>'visible'
          UNION
          SELECT o.copyId FROM archive_origins o JOIN messages s ON s.id=o.sourceId
            JOIN threads h ON h.id=s.threadId LEFT JOIN archive_marks a ON a.messageId=s.id
            WHERE h.active=0 OR COALESCE(a.revision,0)<>o.revision
          UNION
          SELECT e.copyId FROM hidden h JOIN archive_edges e ON e.sourceId=h.messageId
        ) SELECT messageId FROM hidden;
    `);
    initSessions(db);
    db.exec('COMMIT');
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK');
  }
}

export function createArchive(options) {
  const { get, all, run, notify, threadFor, members, createSpace, enqueue } = options;
  const sessions = createSessions(options);
  const selection = createSelection(options);
  const isPrivate = turnId => Boolean(get('SELECT 1 FROM archive_private WHERE turnId=?', turnId));

  function markPrivate(scope, turnId, memberId) {
    const target = members(scope.teamId, scope.threadId).find(m => m.id === memberId && m.carrier !== 'mcp');
    const turn = get('SELECT targets,relay FROM turns WHERE id=? AND threadId=? AND teamId=?', turnId, scope.threadId, scope.teamId);
    if (!target || turn?.targets !== JSON.stringify([memberId]) || turn.relay) reject(403, '私密消息只能发送给指定成员');
    run('INSERT INTO archive_private VALUES (?,?,?,?,?)', turnId, memberId, target.provider, target.carrier, target.accountId);
  }

  function validateSource(scope, messageId, privateTo) {
    const row = get(`SELECT m.id,p.memberId,p.provider,p.carrier,p.accountId FROM messages m
      LEFT JOIN archive_private p ON p.turnId=m.turnId
      WHERE m.threadId=? AND m.teamId=? AND m.id=? AND (m.role='assistant' OR m.status='delivered')
        AND NOT EXISTS(SELECT 1 FROM archive_hidden x WHERE x.messageId=m.id)`,
    scope.threadId, scope.teamId, required(messageId, '消息来源'));
    if (!row) reject(403, '消息来源不可用');
    if (row.memberId && (privateTo !== row.memberId || !members(scope.teamId, scope.threadId).some(member =>
      member.id === row.memberId && member.provider === row.provider &&
      member.carrier === row.carrier && member.accountId === row.accountId))) reject(403, '私密消息只能由原收件人引用');
  }

  function snapshot(scope) {
    const trash = all(`SELECT m.id,m.role,m.timestamp,m.memberId,m.text,m.status FROM archive_marks a
      JOIN messages m ON m.id=a.messageId WHERE a.state='trash' AND m.threadId=?
        AND NOT EXISTS(SELECT 1 FROM archive_edges e JOIN archive_hidden x ON x.messageId=e.sourceId WHERE e.copyId=m.id)
        AND NOT EXISTS(SELECT 1 FROM archive_origins o JOIN messages s ON s.id=o.sourceId JOIN threads h ON h.id=s.threadId
          LEFT JOIN archive_marks p ON p.messageId=o.sourceId
          WHERE o.copyId=m.id AND (h.active=0 OR COALESCE(p.revision,0)<>o.revision))
      ORDER BY m.rowid DESC`, scope.threadId);
    const branches = all(`SELECT h.id AS threadId,h.name,b.messageId FROM archive_branches b
      JOIN threads h ON h.id=CASE WHEN b.branchId=? THEN b.parentId ELSE b.branchId END
      WHERE h.active=1 AND (b.parentId=? OR b.branchId=?) ORDER BY b.rowid`,
    scope.threadId, scope.threadId, scope.threadId);
    return { trash, branches, ...sessions.snapshot(scope) };
  }

  function copy(target, packet) {
    const { messageId } = enqueue(target, packet.text, [], false, null, null, { mode: 'note', targets: [], relay: false });
    packet.items.forEach(({ messageId: id, kind, seq, start, end, blockId }) => {
      const selector = JSON.stringify({ messageId: id, kind, seq, start, end, blockId });
      run(`INSERT INTO archive_origins VALUES (?,?,COALESCE((SELECT revision FROM archive_marks WHERE messageId=?),0),?)`,
        messageId, id, id, selector);
    });
    return messageId;
  }

  function notifyCopies(scope, messageId = null) {
    const copies = all(`WITH RECURSIVE affected(id) AS (
        SELECT id FROM messages WHERE threadId=? AND (? IS NULL OR id=?)
        UNION SELECT e.copyId FROM archive_edges e JOIN affected a ON e.sourceId=a.id
      ) SELECT DISTINCT m.threadId FROM affected a JOIN messages m ON m.id=a.id
      JOIN threads h ON h.id=m.threadId WHERE h.active=1 AND h.projectId=? AND m.threadId<>?`,
    scope.threadId, messageId, messageId, scope.projectId, scope.threadId);
    copies.forEach(row => notify({ ...scope, threadId: row.threadId }, 'message.sourceChanged'));
  }

  function command(scope, input) {
    const { threadId, userId, projectId, teamId } = scope;
    const { type } = input;
    // The actual unlink follows in the same command transaction. A rejected
    // operation rolls back these invalidations along with the permission change.
    if (type === 'thread.unlink') return notifyCopies(scope);
    if (type === 'thread.branch' || type === 'message.forward') {
      if (input.authorize !== true) reject(403, '跨会话操作需要明确授权');
      const rows = selection.history(scope, true);
      if (type === 'message.forward') {
        const target = threadFor(userId, input.targetThreadId, 'write');
        if (target.projectId !== projectId || target.teamId !== teamId || target.threadId === threadId) {
          reject(403, '只能转发到本项目的其他会话');
        }
        const packet = selection.pack(scope, rows, input.items, true, true);
        if (!input.previewDigest) reject(403, '转发前请先预览并授权');
        if (input.previewDigest !== packet.digest) reject(409, '选中内容已变化，请重新预览并授权');
        const messageId = copy(target, packet);
        notify(scope, type, userId);
        return { targetThreadId: target.threadId, messageId };
      }
      const index = rows.findIndex(row => row.id === input.messageId && row.canForward);
      if (index < 0) reject(403, '分支起点不可用');
      const branchThreadId = createSpace(userId, { type: 'thread.create', projectId, name: input.name }).threadId;
      const target = threadFor(userId, branchThreadId, 'write');
      const copies = new Map(rows.slice(0, index + 1).filter(row => row.canForward).map(row => {
        const packet = selection.pack(scope, [row], [{ kind: 'message', messageId: row.id }], true, true);
        return [row.id, copy(target, packet)];
      }));
      sessions.branch(scope, target, input.messageId, copies);
      run('INSERT INTO archive_branches VALUES (?,?,?)', threadId, branchThreadId, input.messageId);
      notify(scope, type, userId);
      return { branchThreadId };
    }
    if (!['message.edit','message.tag','message.withdraw','message.trash','message.restore'].includes(type)) {
      return sessions.command(scope, input);
    }

    const messageId = required(input.messageId, '消息');
    const message = get('SELECT * FROM messages WHERE id=? AND threadId=?', messageId, threadId);
    if (!message) reject(403, '消息不属于当前会话');
    if (type === 'message.restore') {
      if (!run("UPDATE archive_marks SET state='visible' WHERE messageId=? AND state='trash'", messageId).changes ||
          get('SELECT 1 FROM archive_hidden WHERE messageId=?', messageId)) reject(409, '无法恢复此消息');
    } else {
      const [row] = selection.annotate(scope, [message], true);
      if (!row?.canTag) reject(409, '消息已隐藏或仍在处理中');
      run('INSERT OR IGNORE INTO archive_marks(messageId) VALUES (?)', messageId);
      if (type === 'message.tag') {
        run('UPDATE archive_marks SET tags=? WHERE messageId=?', JSON.stringify(labels(input.tags, '消息标签')), messageId);
      } else if (type === 'message.edit') {
        if (!row.canEdit) reject(403, '只能编辑自己的原始消息');
        const text = field(required(input.text, '消息'), '消息', 65536);
        run('UPDATE messages SET text=? WHERE id=?', text, messageId);
        run('UPDATE archive_marks SET editedAt=?,revision=revision+1 WHERE messageId=?', Date.now(), messageId);
      } else {
        if (!row.canTrash) reject(409, '请先结束引用此消息的任务');
        if (type === 'message.withdraw' && !row.canWithdraw) reject(403, '只能撤回自己的消息');
        run('UPDATE archive_marks SET state=? WHERE messageId=?', type === 'message.trash' ? 'trash' : 'withdrawn', messageId);
      }
    }
    notify(scope, type, isPrivate(message.turnId) ? userId : undefined);
    if (type !== 'message.tag') notifyCopies(scope, messageId);
    return { messageId };
  }

  return { command, snapshot, isPrivate, markPrivate, validateSource, read: selection.read,
    annotate: selection.annotate, recordSession: sessions.recordSession, resumeContext: sessions.resumeContext };
}
