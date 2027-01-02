import { byteCount, check, displayable, MAX_BODY, members, Route, shape } from './Protocol';

// Labels and executable names are display-only. Only a known id can be sent.
export interface MemberSpec {
  id: string;
  name: string;
  binary: string;
  protocol: string;
}

export const CATALOG: MemberSpec[] = [
  { id: 'claude', name: 'Claude Code', binary: 'claude', protocol: 'Claude JSON' },
  { id: 'codex', name: 'Codex', binary: 'codex', protocol: 'app-server' },
  { id: 'antigravity', name: 'Antigravity', binary: 'agy', protocol: 'ACP' },
  { id: 'pi', name: 'Pi', binary: 'pi', protocol: 'Pi RPC' },
  { id: 'kimi', name: 'Kimi Code', binary: 'kimi', protocol: 'ACP / Wire' },
  { id: 'opencode', name: 'OpenCode', binary: 'opencode', protocol: 'ACP' },
  { id: 'deepseek', name: 'DeepSeek (DSH)', binary: 'dsh', protocol: 'ACP' },
  { id: 'grok', name: 'Grok', binary: 'grok', protocol: 'ACP' },
  { id: 'devin', name: 'Devin', binary: 'devin', protocol: 'ACP' },
  { id: 'gemini', name: 'Gemini CLI', binary: 'gemini', protocol: 'ACP' },
  { id: 'copilot', name: 'Copilot', binary: 'copilot', protocol: 'ACP' },
  { id: 'cursor', name: 'Cursor', binary: 'cursor-agent', protocol: 'ACP' },
  { id: 'qwen', name: 'Qwen Code', binary: 'qwen', protocol: 'ACP' },
  { id: 'codebuddy', name: 'CodeBuddy', binary: 'codebuddy', protocol: 'ACP' },
  { id: 'trae', name: 'TRAE CLI', binary: 'traecli', protocol: 'ACP' },
  { id: 'codearts', name: 'CodeArts', binary: 'codearts', protocol: 'HTTP' }
];

export const TURN_LIMIT: number = 12;
export const TOPIC_LIMIT: number = 6;
export const TEXT_LIMIT: number = 1024;
export type Operation = 'probe' | 'chat';
export type MemberState = 'absent' | 'found' | 'verified' | 'auth' | 'blocked' | 'failed' | 'replied';
export type TurnState = 'busy' | 'verified' | 'auth' | 'blocked' | 'failed' | 'replied';

export interface Member {
  id: string;
  state: MemberState;
}

export interface Turn {
  seq: number;
  id: string;
  op: Operation;
  text: string;
  topic?: number;
}

export interface TurnResult extends Turn {
  state: TurnState;
  reply: string;
}

export interface Fleet {
  v: number;
  restored?: number;
  phase: 'idle' | 'busy';
  seq: number;
  members: Member[];
  messages: TurnResult[];
}

export function memberIndex(id: string): number {
  return CATALOG.findIndex((item: MemberSpec): boolean => item.id === id);
}

export function canTurn(view: Fleet, index: number): boolean {
  return view.phase === 'idle' && view.seq < TURN_LIMIT && index >= 0 && index < view.members.length &&
    view.members[index].state !== 'absent';
}

export function draftBytes(text: string): number {
  try {
    return byteCount(text);
  } catch {
    return -1;
  }
}

export function draftError(text: string): string {
  const size = draftBytes(text);
  if (size < 0 || /[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(text)) {
    return '含有不支持的字符';
  }
  if (size > TEXT_LIMIT) {
    return '超过 1024 字节';
  }
  if (/^[\s\u0085]*$/.test(text)) {
    return '请输入正文';
  }
  return '';
}

export function topicCount(view: Fleet): number {
  let count = 0;
  for (const item of view.messages) {
    count = Math.max(count, item.topic ?? 0);
  }
  return count;
}

function checkTurn(turn: Turn, session: string, pin: string, version: number): void {
  check(Number.isInteger(turn.seq) && turn.seq >= 1 && turn.seq <= TURN_LIMIT && memberIndex(turn.id) >= 0);
  if (version === 3) {
    const topic = turn.topic ?? 0;
    check(Number.isInteger(topic) && topic >= 1 && topic <= Math.min(TOPIC_LIMIT, turn.seq));
  } else {
    check(version === 2 && turn.topic === undefined);
  }
  displayable(turn.text, TEXT_LIMIT, session, pin);
  check((turn.op === 'probe' && turn.text === '') || (turn.op === 'chat' && draftError(turn.text) === ''));
}

export function encodeTurn(turn: Turn, session: string, pin: string, version: number = 2): string {
  shape(turn, version === 3 ? ['seq', 'id', 'op', 'text', 'topic'] : ['seq', 'id', 'op', 'text']);
  checkTurn(turn, session, pin, version);
  const fields: Turn = { seq: turn.seq, id: turn.id, op: turn.op, text: turn.text };
  if (version === 3) {
    fields.topic = turn.topic;
  }
  const body = JSON.stringify(fields);
  check(byteCount(body) <= 8192);
  return body;
}

function checkResult(item: TurnResult, session: string, pin: string, version: number): void {
  shape(item, version === 3 ? ['seq', 'id', 'op', 'text', 'topic', 'state', 'reply'] :
    ['seq', 'id', 'op', 'text', 'state', 'reply']);
  checkTurn(item, session, pin, version);
  displayable(item.reply, 2048, session, pin);
  if (item.state === 'replied') {
    check(item.op === 'chat' && !/^[\s\u0085]*$/.test(item.reply) && !item.reply.includes('\r'));
  } else {
    check(item.reply === '' && (['auth', 'blocked', 'failed', 'busy'].includes(item.state) ||
      (item.state === 'verified' && item.op === 'probe')));
  }
}

export function parseFleet(raw: string, session: string, pin: string): Fleet {
  check(byteCount(raw) <= MAX_BODY);
  const view = JSON.parse(raw) as Fleet;
  const hasTopics = view.v === 3;
  shape(view, hasTopics ? ['v', 'phase', 'seq', 'members', 'messages', 'restored'] :
    ['v', 'phase', 'seq', 'members', 'messages']);
  check((hasTopics || view.v === 2) && (view.phase === 'idle' || view.phase === 'busy'));
  check(Array.isArray(view.members) && view.members.length === CATALOG.length);
  check(Array.isArray(view.messages) && view.seq === view.messages.length && view.seq <= TURN_LIMIT);
  if (hasTopics) {
    const restored = view.restored ?? -2;
    const completed = view.phase === 'busy' ? view.seq - 1 : view.seq;
    check(Number.isInteger(restored) && restored >= -1 && restored <= completed);
  }
  members(raw, (hasTopics ? 6 : 5) + CATALOG.length * 2 + view.seq * (hasTopics ? 7 : 6), view.restored === -1);
  check(view.phase !== 'busy' || view.seq > 0);
  const last: string[] = [];
  for (let i = 0; i < CATALOG.length; i++) {
    const item = view.members[i];
    shape(item, ['id', 'state']);
    check(item.id === CATALOG[i].id);
    last.push('');
  }
  // Replay every completed result. A busy turn never changes the member
  // and cannot hide or replace the previous result for the same member.
  let highest = 0;
  for (let i = 0; i < view.seq; i++) {
    const item = view.messages[i];
    checkResult(item, session, pin, view.v);
    if (hasTopics) {
      const topic = item.topic ?? 0;
      check(topic <= highest + 1);
      highest = Math.max(highest, topic);
    }
    const index = memberIndex(item.id);
    check(item.seq === i + 1 && view.members[index].state !== 'absent');
    check((item.state === 'busy') === (view.phase === 'busy' && i === view.seq - 1));
    if (item.state !== 'busy') {
      last[index] = item.state;
    }
  }
  for (let i = 0; i < CATALOG.length; i++) {
    const state = view.members[i].state;
    check(last[i] ? state === last[i] : (state === 'absent' || state === 'found'));
  }
  return view;
}

function sameTurn(left: Turn, right: Turn): boolean {
  return left.seq === right.seq && left.id === right.id && left.op === right.op && left.text === right.text &&
    left.topic === right.topic;
}

// One paired window is the sole writer. A GET after a lost POST can find
// the old snapshot, the exact busy turn, or its exact completed result.
export function verifyFleet(before: Fleet | undefined, after: Fleet, route: Route, pending?: Turn): void {
  check(route === '/desk' || route === '/turn');
  if (!before) {
    check(route === '/desk' && after.phase === 'idle' && after.seq === Math.max(0, after.restored ?? 0));
    return;
  }
  check(after.v === before.v && after.restored === before.restored);
  const appended = after.seq === before.seq + 1;
  if (route === '/turn') {
    check(appended && after.phase === 'busy');
  }
  if (appended) {
    if (!pending) {
      throw new Error('invalid');
    }
    check(canTurn(before, memberIndex(pending.id)) && sameTurn(pending, after.messages[before.seq]));
  } else {
    check(after.seq === before.seq);
  }
  for (let i = 0; i < before.seq; i++) {
    const a = before.messages[i];
    const b = after.messages[i];
    check(sameTurn(a, b));
    check(a.state === 'busy' || (a.state === b.state && a.reply === b.reply));
  }
  for (let i = 0; i < CATALOG.length; i++) {
    check((before.members[i].state === 'absent') === (after.members[i].state === 'absent'));
  }
}
