import { assistantProse } from './assistant-prose.js';
import { field, reject, required } from './validation.mjs';

// Operator vocabulary and semantics follow shared-rules.md. Do not match quotations, plugin data or replayed assistant text.
const corrections=new Map([
  [['脚手架'],'按原委托补齐用户可以实际操作的交付路径。'],
  [['第一性原理','数学之美'],'复核目标、事实和约束，删除缺少必要性的步骤。'],
  [['补锅匠'],'检查根因及同类影响，并用反例验证。'],
  [['四象限','unknown-first'],'先验证最可能推翻当前方案的未知因素。'],
  [['钛合金裤衩子','钛合金内裤','防弹内裤'],'消除不必要的限制，遵守真实的权限边界。'],
  [['汉弗莱喵'],'给出明确结论，在授权范围内承担后续行动。'],
].flatMap(([names,value])=>names.map(name=>[name,value])));
export function correction(text) {
  if(typeof text!=='string') return;
  const direct=text.trim().replace(/^(?:@[^\s]+\s+)+/u,'').replace(/^纠偏[：:]\s*/u,'');
  const word=direct.split(/[:：]/u,1)[0].replace(/[。!！]+$/u,'').trim();
  if(word==='星星罐子') return {word,stop:true};
  if(corrections.has(word)) return {word,instruction:corrections.get(word)};
}

const normalize = value => value.normalize('NFKC').toLowerCase();

function mentions(text, roster) {
  const normalized = normalize(text);
  const tokens = [...normalized.matchAll(/(?:^|[\s,;、(])@(?=[^\s@])/gu)];
  if (!tokens.length) return [];
  const keys = new Set(['all']);
  for (const member of roster) {
    [member.id, member.name, member.group, ...member.aliases].filter(Boolean).forEach(name => keys.add(normalize(name)));
  }
  // A client or group name may contain spaces. Prefer the longest complete
  // name, never a short prefix of another member's name or an email address.
  const names = [...keys].sort((a, b) => b.length - a.length);
  return [...new Set(tokens.flatMap(match => {
    const tail = normalized.slice(match.index + match[0].length);
    const token = names.find(name => tail.startsWith(name) && /^(?:$|[\s,;、。!?):\]}]|\.(?![\p{L}\p{N}]))/u.test(tail.slice(name.length)));
    if (!token || !roster.length) reject(400, '找不到可用收件人，请检查 @ 名字');
    if (token === 'all') return roster.map(member => member.id);
    const named = roster.filter(member =>
      [member.id, member.name, ...member.aliases].some(name => normalize(name) === token));
    const group = roster.filter(member => normalize(member.group) === token);
    if (named.length > 1 || (named.length && group.some(member => member !== named[0]))) {
      reject(400, '收件人重名，请明确选择成员');
    }
    return (named.length ? named : group).map(member => member.id);
  }))];
}

// Preview and submission use the same current roster. An explicit note is
// never dispatched even when its content quotes another person's mention.
export function route(input, members, draft = false) {
  const roster = members.filter(member => member.carrier !== 'mcp');
  const ids = roster.map(member => member.id);
  const text = input.text ?? '';
  const requested = input.type === 'note.save' ? 'note' : input.mode;
  if (typeof text !== 'string' || (requested !== undefined && !['note','direct','group','relay'].includes(requested)) ||
      (input.relay !== undefined && typeof input.relay !== 'boolean')) reject(400, '无效的发送方式');
  if (requested === 'note') return { targets: [], mode: 'note', relay: false };
  const mentioned = draft ? [] : mentions(text, roster);
  const targets = mentioned.length ? mentioned : input.targets === undefined ? ids : input.targets;
  const relay = requested === 'relay' || input.relay === true;
  if (!Array.isArray(targets) || new Set(targets).size !== targets.length || !targets.every(id => ids.includes(id)) ||
      (!targets.length && (requested || relay))) {
    reject(400, '无效的投递目标');
  }
  if (requested === 'direct' && targets.length !== 1 && !mentioned.length) reject(400, '单发请选择一名成员');
  const mode = relay ? 'relay' : !targets.length ? 'note' : targets.length === 1 && requested !== 'group' ? 'direct' : 'group';
  return { targets, mode, relay };
}

function attachments(items) {
  if (!Array.isArray(items) || items.length > 8) reject(400, '最多八个附件');
  let bytes = 0;
  return items.map(item => {
    const name = field(required(item?.name, '文件名'), '文件名', 255);
    const type = required(item.type, '文件类型').toLowerCase();
    const data = item.data;
    const prefix = 'data:' + type + ';base64,';
    if (/[\\/\x00-\x1F:]/.test(name) || name === '.' || name === '..' ||
        !/^[a-z0-9.+_-]+\/[a-z0-9.+_-]+$/.test(type) || typeof data !== 'string' || !data.startsWith(prefix)) {
      reject(400, '无效的附件');
    }
    const value = data.slice(prefix.length);
    bytes += Buffer.byteLength(value, 'base64');
    if (bytes > 2 * 1024 * 1024) reject(413, '附件合计不能超过 2 MiB');
    if (Buffer.from(value, 'base64').toString('base64') !== value) reject(400, '无效的附件编码');
    return { name, type, data };
  });
}

export function compose(get, threadId, input, members) {
  const draft = input.type === 'draft.save';
  const routeInfo = route(input, members, draft);
  const files = attachments(input.attachments ?? []);
  const raw = input.text ?? '';
  if (!draft && !files.length) required(raw, '消息');
  const references = input.references ?? [];
  const replyTo = input.replyTo ?? null;
  if (!Array.isArray(references) || references.length > 20 || new Set(references).size !== references.length) {
    reject(400, '无效的引用');
  }
  for (const id of replyTo === null ? references : [...references, replyTo]) {
    if (!get(`SELECT 1 FROM messages WHERE threadId=? AND id=? AND (role='assistant' OR status='delivered')`,
      threadId, required(id, '消息来源'))) reject(403, '来源不属于当前线程');
  }
  const directive=!draft && routeInfo.mode!=='note' ? correction(raw) : undefined;
  return { ...routeInfo, text: raw, attachments: files, replyTo, references, ...(directive && {correction:directive}) };
}

export function readContext(get, projectId, threadId, originTriggerMessageId) {
  const details = get('SELECT body FROM message_details WHERE messageId=?', originTriggerMessageId);
  const { attachments = [], replyTo, references = [], correction:directive, followUpFrom } = JSON.parse(details?.body ?? '{}');
  const rules = get('SELECT rules FROM project_rules WHERE projectId=?', projectId)?.rules ?? '';
  const source = id => {
    const row = get('SELECT id,role,text,status FROM messages WHERE threadId=? AND id=?', threadId, id);
    if (!row) reject(403, '消息引用不可用');
    return { id, text: row.role === 'assistant' ? assistantProse(row.text, row.status !== 'completed') : row.text };
  };
  return { attachments, ...(followUpFrom && {followUpFrom}), context: { rules, ...(directive && {correction:directive}), replyTo: replyTo ? source(replyTo) : null, references: references.map(source) } };
}
