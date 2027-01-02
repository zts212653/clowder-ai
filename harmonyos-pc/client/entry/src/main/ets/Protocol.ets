// No platform imports. All incoming values are checked before they reach the UI.
export const ORIGIN: string = 'https://127.0.0.1:31443';
export const MAX_FILE: number = 8192;
export const MAX_BODY: number = 65536;
export const SESSION_MS: number = 30 * 60 * 1000;

export type Phase = 'ready' | 'writing' | 'written' | 'reading' | 'done' | 'error' |
  'reviewable' | 'reviewing' | 'reviewed' | 'reviewFailed';
export type Route = '/pair' | '/desk' | '/write' | '/read' | '/review' | '/turn' | '/revoke';
export interface Identity {
  ca: string;
  pin: string;
}
export interface PairFile extends Identity {
  v: number;
  ticket: string;
}
interface SessionReply {
  v: number;
  session: string;
}
interface RevokeReply {
  v: number;
  revoked: boolean;
}
export interface Message {
  role: 'user' | 'agent' | 'reviewer';
  text: string;
}
export interface Desk {
  v: number;
  project: string;
  topic: string;
  phase: Phase;
  messages: Message[];
  source: string;
  proof: string;
}

export function check(valid: boolean): void {
  if (!valid) {
    throw new Error('invalid');
  }
}

// Count bytes after unescaping the JSON. Lone surrogates have no UTF-8 encoding.
export function byteCount(value: string): number {
  let size = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      size++;
    } else if (code < 0x800) {
      size += 2;
    } else if (code >= 0xd800 && code < 0xe000) {
      const low = value.charCodeAt(++i);
      check(code < 0xdc00 && low >= 0xdc00 && low < 0xe000);
      size += 4;
    } else {
      size += 3;
    }
  }
  return size;
}

export function shape(object: Object, fields: string[]): void {
  check(object !== null && typeof object === 'object' && !Array.isArray(object));
  const keys = Object.keys(object);
  check(keys.length === fields.length);
  for (let i = 0; i < keys.length; i++) {
    check(fields.includes(keys[i]));
  }
}

// For a validated, fixed schema, the number of object members before parsing
// must equal the number retained by JSON.parse. Reject duplicate keys too.
export function members(raw: string, expected: number, temporary: boolean = false): void {
  let quoted = false;
  let count = 0;
  for (let i = 0; i < raw.length; i++) {
    if (quoted && raw[i] === '\\') {
      i++;
    } else if (raw[i] === '"') {
      quoted = !quoted;
    } else if (!quoted && raw[i] === ':') {
      count++;
    } else if (!quoted && raw[i] === '-') {
      // Only the v3 restored=-1 sentinel can be negative. Do not accept
      // -0, a second minus sign, or negative values in any other frame.
      check(temporary && raw[i + 1] === '1' && !/[0-9]/.test(raw.charAt(i + 2)));
      temporary = false;
    } else if (!quoted && (raw[i] === '.' || raw[i] === 'E' ||
      (raw[i] === 'e' && i > 0 && raw[i - 1] >= '0' && raw[i - 1] <= '9'))) {
      // All numeric wire fields are integers. JSON.parse would
      // otherwise coerce e.g. 1.00000000000000001 to 1.
      check(false);
    }
  }
  check(count === expected);
}

function token(text: string): boolean {
  return typeof text === 'string' && text.length === 43 && /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(text);
}

function singlePem(ca: string): boolean {
  if (typeof ca !== 'string' || ca.length > 8000) {
    return false;
  }
  const lines = ca.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  if (lines.shift() !== '-----BEGIN CERTIFICATE-----' || lines.pop() !== '-----END CERTIFICATE-----' ||
    lines.includes('')) {
    return false;
  }
  const encoded = lines.join('');
  return encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded);
}

export function parseFile(raw: string): PairFile {
  check(byteCount(raw) <= MAX_FILE);
  const file = JSON.parse(raw) as PairFile;
  shape(file, ['v', 'ca', 'pin', 'ticket']);
  members(raw, 4);
  check(file.v === 1 && singlePem(file.ca) && token(file.ticket));
  check(typeof file.pin === 'string' && file.pin.length === 44 &&
    /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/.test(file.pin));
  return file;
}

export function parseSession(raw: string, ticket: string): string {
  const reply = JSON.parse(raw) as SessionReply;
  shape(reply, ['v', 'session']);
  members(raw, 2);
  check(reply.v === 1 && token(reply.session) && reply.session !== ticket);
  return reply.session;
}

export function checkRevoked(raw: string): void {
  const reply = JSON.parse(raw) as RevokeReply;
  shape(reply, ['v', 'revoked']);
  members(raw, 2);
  check(reply.v === 1 && reply.revoked === true);
}

export function displayable(value: string, limit: number, session: string, pin: string): void {
  check(typeof value === 'string' && byteCount(value) <= limit);
  check(!value.includes(session) && !value.includes(pin) && !value.includes('-----BEGIN CERTIFICATE-----'));
  check(!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value));
}

export function hasReview(phase: Phase): boolean {
  return phase === 'reviewable' || phase === 'reviewing' || phase === 'reviewed' || phase === 'reviewFailed';
}

// Match a whole identifier, never just a prefix of a different readback.
function containsProof(text: string, proof: string): boolean {
  let at = text.indexOf(proof);
  while (at >= 0) {
    if (!/[A-Za-z0-9_-]/.test(text.charAt(at - 1)) && !/[A-Za-z0-9_-]/.test(text.charAt(at + proof.length))) {
      return true;
    }
    at = text.indexOf(proof, at + 1);
  }
  return false;
}

function checkReview(view: Desk): void {
  const complete = view.phase === 'reviewed';
  check(view.messages.length === (complete ? 6 : 4));
  check(view.source.trim().length > 0 && view.proof.trim().length > 0);
  check(view.messages.every((item: Message): boolean => item.text.trim().length > 0));
  for (let i = 0; i < 4; i++) {
    check(view.messages[i].role === (i % 2 === 0 ? 'user' : 'agent'));
  }
  if (complete) {
    check(view.messages[4].role === 'user' && view.messages[5].role === 'reviewer');
    check(containsProof(view.messages[5].text, view.proof));
  }
}

// Both old paths keep the first tool results during subsequent actions.
// The legacy driver can explicitly drop all results when it aborts.
export function checkHistory(before: Desk, after: Desk): void {
  check(before.project === after.project && before.topic === after.topic);
  if (after.phase === 'error' && !after.source && !after.proof && !after.messages.length) {
    return;
  }
  const frozen = before.phase === after.phase || isNextAction(before.phase, after.phase);
  check(((!before.source && !frozen) || before.source === after.source) &&
    ((!before.proof && !frozen) || before.proof === after.proof));
  check(!frozen || before.messages.length === after.messages.length);
  check(before.messages.length <= after.messages.length);
  for (let i = 0; i < before.messages.length; i++) {
    check(before.messages[i].role === after.messages[i].role && before.messages[i].text === after.messages[i].text);
  }
}

function isNextAction(before: Phase, after: Phase): boolean {
  return (before === 'ready' && after === 'writing') || (before === 'written' && after === 'reading') ||
    (before === 'reviewable' && after === 'reviewing');
}

export function parseDesk(raw: string, session: string, pin: string): Desk {
  check(byteCount(raw) <= MAX_BODY);
  const view = JSON.parse(raw) as Desk;
  shape(view, ['v', 'project', 'topic', 'phase', 'messages', 'source', 'proof']);
  check(view.v === 1 && (hasReview(view.phase) ||
    ['ready', 'writing', 'written', 'reading', 'done', 'error'].includes(view.phase)));
  check(Array.isArray(view.messages) && view.messages.length <= 8);
  members(raw, 7 + view.messages.length * 2);
  displayable(view.project, 256, session, pin);
  displayable(view.topic, 256, session, pin);
  displayable(view.source, 16384, session, pin);
  displayable(view.proof, 256, session, pin);
  for (let i = 0; i < view.messages.length; i++) {
    const message = view.messages[i];
    shape(message, ['role', 'text']);
    check(message.role === 'agent' || message.role === 'user' ||
      (message.role === 'reviewer' && view.phase === 'reviewed' && i === 5));
    displayable(message.text, 4096, session, pin);
  }
  if (hasReview(view.phase)) {
    checkReview(view);
  }
  return view;
}

export function acceptsJson(header: Object): boolean {
  if (!header || typeof header !== 'object' || Array.isArray(header)) {
    return false;
  }
  const record = header as Record<string, Object>;
  const keys = Object.keys(record);
  let found = false;
  for (let i = 0; i < keys.length; i++) {
    const key = keys[i].toLowerCase();
    if (key === 'set-cookie' || key === 'set-cookie2') {
      return false;
    }
    if (key !== 'content-type') {
      continue;
    }
    const value = record[keys[i]];
    const item: Object = Array.isArray(value) && value.length === 1 ? value[0] : value;
    if (found || typeof item !== 'string' ||
      !/^\s*application\/json\s*(;\s*charset\s*=\s*("utf-8"|utf-8)\s*)?$/i.test(item)) {
      return false;
    }
    found = true;
  }
  return found;
}

export function working(phase: Phase): boolean {
  return phase === 'writing' || phase === 'reading' || phase === 'reviewing';
}

export function isAction(route: Route): boolean {
  return route === '/write' || route === '/read' || route === '/review' || route === '/turn';
}

export function allowsAction(route: Route, phase: Phase): boolean {
  return (route === '/write' && phase === 'ready') || (route === '/read' && phase === 'written') ||
    (route === '/review' && phase === 'reviewable');
}

export function verifyProgress(before: Phase, route: Route, after: Phase): void {
  if (isAction(route)) {
    const busy = route === '/write' ? 'writing' : route === '/read' ? 'reading' : 'reviewing';
    check(allowsAction(route, before) && after === busy);
    return;
  }
  check(route === '/desk');
  if (before === 'error' || before === 'done' || before === 'reviewed' || before === 'reviewFailed') {
    check(after === before);
    return;
  }
  // A reconnect or conflict may skip intermediate snapshots. Once the
  // optional branch is visible it cannot switch back to the legacy ending.
  const steps = ['ready', 'writing', 'written', 'reading', 'reviewable', 'reviewing'];
  check(after === 'error' || after === 'reviewed' || after === 'reviewFailed' ||
    (after === 'done' && !hasReview(before)) || steps.indexOf(after) >= steps.indexOf(before));
}
