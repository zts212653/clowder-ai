import { fingerprint, reject, required } from './validation.mjs';

function blocks(row, artifacts) {
  const code = [...row.text.matchAll(/^```([^\n`]*)\r?\n([\s\S]*?)^```[ \t]*\r?$/gm)];
  return [
    ...code.map(([,language,text], index) => ({
      id: 'code:' + index + ':' + fingerprint(text), title: language.trim() || '代码', text: text.trimEnd(),
    })),
    ...artifacts.map(item => ({ id: 'artifact:' + item.id, title: item.title, text: item.html })),
  ];
}

export function createSelection({ get, all, threadFor }) {
  // Feed both ordinary projections and archive requests from the same set of
  // visible message IDs. Never trust a client-supplied author, excerpt or text.
  function annotate(scope, rows, own) {
    // A retry consumes the previous input or relay answer. Ordinary references
    // stay revocable and are rechecked separately at dispatch.
    const meta = new Map(all(`WITH RECURSIVE busy_sources(id) AS (
        SELECT w.id FROM messages w LEFT JOIN queue q ON q.sourceId=w.id
          WHERE w.threadId=? AND (w.status='running' OR q.sourceId IS NOT NULL)
        UNION SELECT e.sourceId FROM busy_sources b JOIN archive_edges e ON e.copyId=b.id
      ) SELECT m.id,p.memberId AS privateTo,a.tags,a.editedAt,
        m.turnId IN (SELECT w.turnId FROM busy_sources b JOIN messages w ON w.id=b.id) AS busy,
        EXISTS(SELECT 1 FROM council_turns u JOIN council_tasks t ON t.id=u.taskId
          WHERE u.turnId=m.turnId AND json_extract(t.body,'$.status') NOT IN ('completed','stopped')) AS pending
      FROM messages m LEFT JOIN archive_private p ON p.turnId=m.turnId
      LEFT JOIN archive_marks a ON a.messageId=m.id
      WHERE m.threadId=? AND (? OR p.turnId IS NULL)
        AND NOT EXISTS(SELECT 1 FROM archive_hidden x WHERE x.messageId=m.id)`,
    scope.threadId, scope.threadId, Number(own)).map(item => [item.id, item]));
    const artifacts = Map.groupBy(all(`SELECT a.* FROM artifacts a JOIN messages m ON a.messageId=m.id
      WHERE m.threadId=? ORDER BY a.rowid`, scope.threadId), item => item.messageId);
    const origins = own ? Map.groupBy(all(`SELECT o.copyId,o.selector,s.threadId FROM archive_origins o
      JOIN messages s ON s.id=o.sourceId JOIN messages m ON m.id=o.copyId
      WHERE m.threadId=? ORDER BY o.rowid`, scope.threadId), item => item.copyId) : new Map();
    return rows.filter(row => meta.has(row.id)).map(row => {
      const { privateTo, tags, editedAt, busy, pending } = meta.get(row.id);
      const origin = origins.get(row.id)?.map(item => ({ threadId: item.threadId, ...JSON.parse(item.selector) }));
      const allowed = Boolean(own && scope.active && !busy && (row.role === 'assistant' || row.status === 'delivered'));
      return { ...row, tags: JSON.parse(tags ?? '[]'), editedAt, ...(privateTo && { privateTo }), ...(origin && { origin }),
        blocks: blocks(row, artifacts.get(row.id) ?? []), canTag: allowed, canTrash: allowed && !pending,
        canEdit: allowed && !pending && row.role === 'user' && !origin, canWithdraw: allowed && !pending && row.role === 'user',
        canForward: allowed && !privateTo };
    });
  }

  function history(scope, own) {
    const rows = all(`SELECT id,threadId,role,text,memberId,timestamp,status FROM messages
      WHERE threadId=? AND (status='delivered' OR (role='assistant' AND status<>'running')) ORDER BY rowid`, scope.threadId);
    return annotate(scope, rows, own);
  }

  function pack(scope, rows, items, own, forward = false) {
    if (!Array.isArray(items) || !items.length) reject(400, '请选择消息或片段');
    const byId = new Map(rows.map(row => [row.id, row]));
    const selected = items.map(item => {
      const { kind, messageId, seq, start, end, blockId } = item ?? {};
      const row = byId.get(messageId);
      if (!row || (forward && !row.canForward)) reject(403, '消息不可用或无权转发');
      let selector = { kind, messageId };
      let title = row.memberId || '用户';
      let text = row.text;
      if (kind === 'cli' && seq === undefined) {
        if (!own || row.role !== 'assistant') reject(403, '无法选择此答复片段');
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > text.length) {
          reject(400, '无效的答复范围');
        }
        text = row.text.slice(start, end);
        if (!text.isWellFormed()) reject(400, '请完整选择字符');
        selector = { kind, messageId, start, end };
        title += ' · CLI';
      } else if (kind === 'cli') {
        if (!own || !Number.isSafeInteger(seq)) reject(403, '无法读取工具记录');
        const event = get('SELECT body FROM message_events WHERE messageId=? AND seq=?', messageId, seq);
        const entry = JSON.parse(event?.body ?? 'null');
        if (entry?.type !== 'tool.result' || !entry.result) reject(403, '工具输出不可用');
        selector = { kind, messageId, seq };
        title += ' · CLI · ' + (entry.name || '工具输出');
        text = entry.result;
      } else if (kind === 'block') {
        const block = row.blocks.find(block => block.id === blockId);
        if (!block) reject(403, '内容块不可用');
        selector = { kind, messageId, blockId };
        title += ' · ' + block.title;
        text = block.text;
      } else if (kind !== 'message') reject(400, '无效的选择类型');
      if (Object.keys(item).some(key => !Object.hasOwn(selector, key))) reject(400, '只能指定选择范围');
      return { ...selector, threadId: scope.threadId, title, text,
        role: row.role, memberId: row.memberId, timestamp: row.timestamp };
    });
    const text = selected.map(item => '[' + item.title + ' · ' + new Date(item.timestamp).toISOString() + ']\n' + item.text)
      .join('\n\n');
    const packet = { threadId: scope.threadId, items: selected, text };
    return { ...packet, digest: fingerprint(packet) };
  }

  function read(userId, threadId, input) {
    const scope = threadFor(userId, threadId);
    if (!scope.active || (input?.threadId != null && input.threadId !== threadId) ||
        (input?.projectId != null && input.projectId !== scope.projectId) ||
        (input?.teamId != null && input.teamId !== scope.teamId) ||
        (input?.userId != null && input.userId !== userId)) reject(403, '无权读取此会话');
    const own = scope.userId === userId;
    const messages = history(scope, own);
    if (input?.type === 'replay') return { messages };
    if (input?.type === 'search') {
      const normalize = text => text.normalize('NFKC').toLowerCase();
      const query = input.query == null && input.tag != null ? '' : normalize(required(input.query, '搜索词'));
      const tag = input.tag == null ? null : required(input.tag, '标签');
      return { messages: messages.filter(row => normalize(row.text).includes(query) && (!tag || row.tags.includes(tag))) };
    }
    if (input?.type === 'locate') {
      const message = messages.find(row => row.id === input.messageId);
      if (!message) reject(403, '无法定位原消息');
      return { message };
    }
    if (input?.type === 'selection' || input?.type === 'export') {
      const entire = input.type === 'export' && input.items === undefined;
      if (entire && !messages.length) return { threadId, items: [], text: '' };
      const items = entire ? messages.map(row => ({ kind: 'message', messageId: row.id })) : input.items;
      return pack(scope, messages, items, own);
    }
    reject(400, '未知的历史查询');
  }

  return { annotate, history, pack, read };
}
