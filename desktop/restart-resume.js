'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * One-shot hand-off written before an update restarts the client. It lives in the user data
 * directory, is written atomically (temp file + rename), is read once, and expires quickly so a
 * stale snapshot can never reopen a conversation the user has moved on from.
 */
const RESTART_RESUME_FILE = 'restart-resume.json';
const RESTART_RESUME_TTL_MS = 15 * 60 * 1000;
const RESTART_RESUME_VERSION = 1;
const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_FUTURE_SKEW_MS = 60 * 1000;
const MAX_ID_LENGTH = 256;
const MAX_TEXT_LENGTH = 20_000;
const MAX_REPLY_LENGTH = 16_000;
const MAX_CONTEXTS = 20;
const MAX_CONTEXT_BYTES = 32 * 1024;
const MAX_TABS = 20;
const MAX_TAB_KEY_LENGTH = 1024;
const MAX_QUEUE = 1_000;
const MAX_ROUTE_LENGTH = 2_048;
/** Desktop launch identity (version/launch nonce) must never travel in a resume URL. */
const DESKTOP_IDENTITY_PARAM_PREFIX = '__clowder_desktop_';
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

const isPlainObject = (value) =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const isExact = (value, allowed) => Object.keys(value).every((key) => allowed.includes(key));

const hasOnly = (value, allowed) => isPlainObject(value) && isExact(value, allowed);

const isIntegerInRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

function isBoundedString(value, max, { allowEmpty = false } = {}) {
  return typeof value === 'string' && value.length <= max && (allowEmpty || value.length > 0);
}

function isContextAttachment(value) {
  if (!isPlainObject(value)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= MAX_CONTEXT_BYTES;
  } catch {
    return false;
  }
}

function readReading(value) {
  if (value == null) return null;
  if (!hasOnly(value, ['messageId', 'block'])) return undefined;
  if (!isBoundedString(value.messageId, MAX_ID_LENGTH)) return undefined;
  if (value.block !== undefined && !isBoundedString(value.block, MAX_ID_LENGTH, { allowEmpty: true })) return undefined;
  return { messageId: value.messageId, ...(value.block !== undefined ? { block: value.block } : {}) };
}

function readReply(value) {
  if (value == null) return null;
  if (!hasOnly(value, ['id', 'content', 'senderCatId'])) return undefined;
  if (!isBoundedString(value.id, MAX_ID_LENGTH)) return undefined;
  if (value.content !== undefined && !isBoundedString(value.content, MAX_REPLY_LENGTH, { allowEmpty: true })) {
    return undefined;
  }
  if (
    value.senderCatId !== undefined &&
    value.senderCatId !== null &&
    !isBoundedString(value.senderCatId, MAX_ID_LENGTH)
  ) {
    return undefined;
  }
  return {
    id: value.id,
    ...(value.content !== undefined ? { content: value.content } : {}),
    ...(value.senderCatId !== undefined ? { senderCatId: value.senderCatId } : {}),
  };
}

function readDraft(value) {
  if (value == null) return null;
  if (!hasOnly(value, ['text', 'contexts', 'reply'])) return undefined;
  const draft = {};
  if (value.text !== undefined) {
    if (!isBoundedString(value.text, MAX_TEXT_LENGTH, { allowEmpty: true })) return undefined;
    draft.text = value.text;
  }
  if (value.contexts !== undefined) {
    if (!Array.isArray(value.contexts) || value.contexts.length > MAX_CONTEXTS) return undefined;
    if (!value.contexts.every(isContextAttachment)) return undefined;
    draft.contexts = value.contexts;
  }
  if (value.reply !== undefined) {
    const reply = readReply(value.reply);
    if (reply === undefined) return undefined;
    if (reply !== null) draft.reply = reply;
  }
  return draft;
}

function readWorkbench(value) {
  if (value == null) return null;
  if (!hasOnly(value, ['open', 'active', 'tabs'])) return undefined;
  if (typeof value.open !== 'boolean') return undefined;
  if (value.active !== undefined && value.active !== null && !isBoundedString(value.active, MAX_TAB_KEY_LENGTH)) {
    return undefined;
  }
  if (!Array.isArray(value.tabs) || value.tabs.length > MAX_TABS) return undefined;
  if (!value.tabs.every((key) => isBoundedString(key, MAX_TAB_KEY_LENGTH))) return undefined;
  const active = value.active ?? null;
  if (active !== null && !value.tabs.includes(active)) return undefined;
  return { open: value.open, active, tabs: [...value.tabs] };
}

function readQueue(value) {
  if (value == null) return null;
  if (!hasOnly(value, ['pending', 'running'])) return undefined;
  if (!isIntegerInRange(value.pending, 0, MAX_QUEUE)) return undefined;
  if (!isIntegerInRange(value.running, 0, MAX_QUEUE)) return undefined;
  return { pending: value.pending, running: value.running };
}

function isLocalPathname(value) {
  if (!isBoundedString(value, MAX_ROUTE_LENGTH)) return false;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return false;
  if (CONTROL_CHARACTERS.test(value)) return false;
  try {
    return new URL(value, 'https://route.invalid').origin === 'https://route.invalid';
  } catch {
    return false;
  }
}

const isSearch = (value) =>
  isBoundedString(value, MAX_ROUTE_LENGTH, { allowEmpty: true }) &&
  (value === '' || value.startsWith('?')) &&
  !CONTROL_CHARACTERS.test(value);

const isHash = (value) =>
  isBoundedString(value, MAX_ROUTE_LENGTH, { allowEmpty: true }) &&
  (value === '' || value.startsWith('#')) &&
  !CONTROL_CHARACTERS.test(value) &&
  !value.includes('\\');

/** Same-origin route only; identity parameters and external/protocol-relative paths are dropped. */
function stripDesktopIdentity(search) {
  if (!search) return search;
  const params = new URLSearchParams(search);
  let changed = false;
  for (const key of [...params.keys()]) {
    if (key.startsWith(DESKTOP_IDENTITY_PARAM_PREFIX)) {
      params.delete(key);
      changed = true;
    }
  }
  if (!changed) return search;
  const next = params.toString();
  return next ? `?${next}` : '';
}

function readRoute(value) {
  if (value == null) return null;
  if (!hasOnly(value, ['pathname', 'search', 'hash'])) return undefined;
  if (!isLocalPathname(value.pathname)) return undefined;
  if (!isSearch(value.search)) return undefined;
  if (!isHash(value.hash)) return undefined;
  return { pathname: value.pathname, search: stripDesktopIdentity(value.search), hash: value.hash };
}

/**
 * Strict, fail-closed validation. Unknown keys are rejected rather than silently carried into the
 * next process, every string is length capped and the serialized snapshot has a byte ceiling.
 * Returns null for anything that is not a complete v1 snapshot.
 */
function validateSnapshot(value, now) {
  if (
    !hasOnly(value, [
      'version',
      'savedAt',
      'threadId',
      'ownerUserId',
      'route',
      'reading',
      'draft',
      'workbench',
      'queue',
    ])
  ) {
    return null;
  }
  if (value.version !== RESTART_RESUME_VERSION) return null;
  if (!isBoundedString(value.threadId, MAX_ID_LENGTH)) return null;
  // Optional owner scope: old snapshots omit it, but a declared value must be a non-empty bounded string.
  if (value.ownerUserId !== undefined && !isBoundedString(value.ownerUserId, MAX_ID_LENGTH)) return null;
  if (!isIntegerInRange(value.savedAt, 1, Number.MAX_SAFE_INTEGER)) return null;
  if (value.savedAt - now > MAX_FUTURE_SKEW_MS || now - value.savedAt > RESTART_RESUME_TTL_MS) return null;
  const route = readRoute(value.route);
  if (route === undefined) return null;
  const reading = readReading(value.reading);
  if (reading === undefined) return null;
  const draft = readDraft(value.draft);
  if (draft === undefined) return null;
  const workbench = readWorkbench(value.workbench);
  if (workbench === undefined) return null;
  const queue = readQueue(value.queue);
  if (queue === undefined) return null;
  const snapshot = {
    version: RESTART_RESUME_VERSION,
    savedAt: value.savedAt,
    threadId: value.threadId,
    ...(value.ownerUserId !== undefined ? { ownerUserId: value.ownerUserId } : {}),
    ...(route !== null ? { route } : {}),
    ...(reading !== null ? { reading } : {}),
    ...(draft !== null ? { draft } : {}),
    ...(workbench !== null ? { workbench } : {}),
    ...(queue !== null ? { queue } : {}),
  };
  if (Buffer.byteLength(JSON.stringify(snapshot), 'utf8') > MAX_SNAPSHOT_BYTES) return null;
  return snapshot;
}

function writeAtomic(file, contents) {
  const directory = path.dirname(file);
  const temporary = path.join(directory, '.' + path.basename(file) + '.' + crypto.randomUUID() + '.tmp');
  try {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(temporary, contents, { mode: 0o600, flag: 'wx', flush: true });
    fs.renameSync(temporary, file);
    return true;
  } catch {
    removeQuietly(temporary);
    return false;
  }
}

function removeQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // Missing is the normal case for a one-shot file.
  }
}

/**
 * @param {{ userDataRoot: string, now?: () => number }} options
 */
function createRestartResume({ userDataRoot, now = Date.now } = {}) {
  if (typeof userDataRoot !== 'string' || !userDataRoot.trim()) {
    throw new TypeError('createRestartResume requires a userDataRoot');
  }
  if (typeof now !== 'function') throw new TypeError('createRestartResume now must be a function');
  const root = path.resolve(userDataRoot);
  const file = path.join(root, RESTART_RESUME_FILE);

  /** Write the snapshot, restamped to the moment it is stored. Returns false and writes nothing on invalid input. */
  function save(input) {
    const at = now();
    if (!Number.isInteger(at) || at < 1) return false;
    const candidate = isPlainObject(input) ? { ...input, version: RESTART_RESUME_VERSION, savedAt: at } : null;
    const snapshot = candidate && validateSnapshot(candidate, at);
    if (!snapshot) return false;
    return writeAtomic(file, JSON.stringify(snapshot));
  }

  /**
   * Claim the file by renaming it first, then read and unlink. Two processes that consume at the
   * same time therefore cannot both receive the snapshot, and a corrupt file still disappears.
   */
  function consume() {
    let stats;
    try {
      stats = fs.lstatSync(file);
    } catch {
      return null;
    }
    if (!stats.isFile() || stats.size > MAX_SNAPSHOT_BYTES) {
      removeQuietly(file);
      return null;
    }
    const claim = path.join(
      root,
      `.${RESTART_RESUME_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.claim`,
    );
    try {
      fs.renameSync(file, claim);
    } catch {
      return null;
    }
    try {
      return validateSnapshot(JSON.parse(fs.readFileSync(claim, 'utf8')), now());
    } catch {
      return null;
    } finally {
      removeQuietly(claim);
    }
  }

  function clear() {
    removeQuietly(file);
  }

  return { save, consume, clear };
}

module.exports = {
  createRestartResume,
  RESTART_RESUME_FILE,
  RESTART_RESUME_TTL_MS,
  RESTART_RESUME_VERSION,
  MAX_SNAPSHOT_BYTES,
};
