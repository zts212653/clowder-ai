// F325 incident 2026-11-24: AGY `read_file` inlines a media file's bytes into the
// conversation (base64 `inlineData`, no file-upload reuse), and every later model call
// re-uploads all of them. Two video-review sessions grew to ~650MB of media; each
// request was ~850MB and could never finish inside AGY's 10-minute stream idle timeout.
// This bounds what one conversation can accumulate. A new session or a short-lived
// sub-task starts a fresh conversation, and therefore a fresh budget.
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MB = 1024 * 1024;
export const AGY_MEDIA_FILE_LIMIT_BYTES = 8 * MB;
export const AGY_MEDIA_CONVERSATION_BUDGET_BYTES = 24 * MB;
// Under the per-account control root `.cat-cafe-native-runs/`, which the guard already
// protects from tool writes, so a session cannot reset its own budget.
const LEDGER_DIR = ['.cat-cafe-native-runs', '.media-budget'];
const CONVERSATION_ID = /^[A-Za-z0-9-]{8,64}$/;

// How AGY 1.5.16 picks what to inline (probed 2026-11-24 with real agy, loopback upstream):
//  1. content: Go's net/http DetectContentType media signatures, plus TIFF;
//  2. otherwise the extension, through Go's mime.TypeByExtension, which on this host is
//     backed by /etc/apache2/mime.types (.ts/.mts/.ogv/.jp2/.psd inline; .heic/.jxl do not);
//  3. then the current model's supported list ("binary file type audio/aiff is not
//     supported by the current model"). That list differs per model, so the guard counts
//     every image/audio/video/PDF type AGY can assign, not one model's subset.
// Built-in extensions apply even on hosts without a system MIME table.
const KIND_BY_EXTENSION = new Map([
  ...'mp4 m4v mov qt webm mkv avi mpg mpeg 3gp 3g2 flv wmv ts mts m2ts ogv'.split(' ').map((ext) => [ext, 'video']),
  ...'wav mp3 m4a aac flac ogg oga opus aif aiff wma amr mka mid midi weba'.split(' ').map((ext) => [ext, 'audio']),
  ...'png jpg jpeg gif webp bmp tif tiff heic heif avif ico cur jp2 psd'.split(' ').map((ext) => [ext, 'image']),
  ['pdf', 'document'],
]);

// The files Go's mime package reads on unix/darwin (shared-mime-info globs2, then mime.types).
const SYSTEM_MIME_TABLES = [
  '/usr/local/share/mime/globs2',
  '/usr/share/mime/globs2',
  '/etc/mime.types',
  '/etc/apache2/mime.types',
  '/etc/apache/mime.types',
  '/etc/httpd/conf/mime.types',
];

function kindOfMimeType(type) {
  if (type === 'application/pdf') return 'document';
  if (type.endsWith('+xml')) return null; // SVG and friends are text; AGY reads them as text
  const top = type.split('/')[0];
  return top === 'image' || top === 'audio' || top === 'video' ? top : null;
}

/** Extension -> media kind from mime.types (`type ext...`) or globs2 (`weight:type:*.ext`) text. */
export function parseMimeTable(text) {
  const kinds = new Map();
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const glob = /^\d+:([^:\s]+):\*\.([A-Za-z0-9_+-]+)(?::|$)/.exec(line);
    const [type, ...exts] = glob ? [glob[1], glob[2]] : line.trim().split(/\s+/);
    const kind = type && kindOfMimeType(type.toLowerCase());
    if (kind) for (const ext of exts) kinds.set(ext.toLowerCase(), kind);
  }
  return kinds;
}

const systemTables = new Map();
function systemMediaKind(ext, files) {
  for (const file of files) {
    if (!systemTables.has(file)) {
      let table = null;
      try {
        table = parseMimeTable(readFileSync(file, 'utf8'));
      } catch {}
      systemTables.set(file, table);
    }
    const kind = systemTables.get(file)?.get(ext);
    if (kind) return kind;
  }
  return null;
}

function extensionKind(absolute, files) {
  const ext = extname(absolute).slice(1).toLowerCase();
  if (!ext) return null;
  return KIND_BY_EXTENSION.get(ext) ?? systemMediaKind(ext, files);
}

const mb = (bytes) => `${(bytes / MB).toFixed(1)}MB`;

// Only paths that work today. The one-shot channel keeps the original (a blind review needs its real
// quality) and leaves this conversation without the bytes. A 12.9MB 5s 1344x768 H3 review clip re-encodes
// to ~0.8MB at 720p with its audio track (2026-11-24 measurement), so sound and motion survive a copy too.
// AGY runs this file from the secret-runtime package copy (packages/mcp-server/dist/runtime/scripts/lib),
// so the tool is not next to it: walk up to the host checkout that holds both (review of #7452@06ac037).
function hostViewingTool(start = dirname(fileURLToPath(import.meta.url))) {
  for (let dir = start; ; dir = dirname(dir)) {
    const tool = join(dir, 'scripts', 'look-at-media.mjs');
    if (existsSync(tool) && existsSync(join(dir, 'packages', 'api', 'package.json'))) return tool;
    if (dirname(dir) === dir) return null;
  }
}
const LOOK_AT_MEDIA = hostViewingTool();
const ASK = LOOK_AT_MEDIA
  ? `To ask about the original without loading it here: \`node ${LOOK_AT_MEDIA} <file> --model <your own model> ` +
    '--question "<what to look or listen for>"` (one upload, only the text answer comes back; each call starts fresh, ' +
    'so put everything the reviewer needs into the question).'
  : '';
const ALTERNATIVES = {
  video:
    `${ASK} To read a copy yourself, re-encode one that keeps sound and motion: `.trimStart() +
    '`ffmpeg -i in.mp4 -vf scale=-2:720 -c:v libx264 -crf 26 -preset veryfast -c:a aac -b:a 96k small.mp4` ' +
    '(cut long clips with -ss/-t). If neither fits, stop and report instead of retrying.',
  audio:
    `${ASK} Or re-encode a smaller copy and read that: `.trimStart() +
    '`ffmpeg -i in.wav -ac 1 -c:a aac -b:a 64k small.m4a` (cut long audio with -ss/-t).',
  image:
    `Downscale a copy and read that: \`sips -Z 2000 in.png --out small.png\` (or \`-Z 1200\` for a quick look). ${ASK}`.trim(),
  document: (
    'Read the text instead (`pdftotext -layout in.pdf out.txt`), or split out only the pages you need ' +
    `(\`pdfseparate -f 3 -l 3 in.pdf page-%d.pdf\`) and read those. ${ASK}`
  ).trim(),
};

const ascii = (buf, start, end) => buf.toString('latin1', start, end);

// AGY decides what to inline by content first (a renamed .bin/.txt mp4 is still inlined;
// review of #7447@6ee74a9). Every media signature in Go's DetectContentType table is here
// with Go's own match condition (no extra format checks that would narrow it: a BMP with
// non-zero reserved bytes is still inlined, #7447@3cf5e50), plus TIFF, which AGY also
// sniffs. A plain-text file that happens to start with one of them is over-counted, as Go
// sniffs it the same way. Fixed leading signatures: [offset, bytes, kind].
const SNIFFED_SIGNATURES = [
  [0, Buffer.from('%PDF-'), 'document'], // an all-ASCII PDF is still inlined
  [0, [0, 0, 1, 0], 'image'], // ICO (Go: image/x-icon)
  [0, [0, 0, 2, 0], 'image'], // CUR (Go: image/x-icon)
  [0, Buffer.from('BM'), 'image'], // BMP; Go matches these two bytes only
  [0, Buffer.from('GIF87a'), 'image'],
  [0, Buffer.from('GIF89a'), 'image'],
  [0, [0x89, 0x50, 0x4e, 0x47], 'image'],
  [0, [0xff, 0xd8, 0xff], 'image'],
  [0, [0x49, 0x49, 0x2a, 0x00], 'image'], // TIFF little-endian
  [0, [0x4d, 0x4d, 0x00, 0x2a], 'image'], // TIFF big-endian
  [0, Buffer.from('ID3'), 'audio'],
  [0, Buffer.from('OggS'), 'audio'],
  [0, Buffer.from('MThd\0\0\0\x06', 'latin1'), 'audio'], // MIDI
  [0, [0x1a, 0x45, 0xdf, 0xa3], 'video'], // Matroska / WebM
];
// Containers AGY does not sniff today (it reaches them only through the extension), kept as a
// cheap margin. Checked only for binary heads, so they can never claim a text file.
const MARGIN_SIGNATURES = [
  [0, Buffer.from('FLV'), 'video'],
  [0, [0x30, 0x26, 0xb2, 0x75, 0x8e, 0x66, 0xcf, 0x11], 'video'], // ASF / WMV
  [0, [0, 0, 1, 0xba], 'video'], // MPEG program stream
  [0, [0, 0, 1, 0xb3], 'video'],
  [0, Buffer.from('fLaC'), 'audio'],
  [0, Buffer.from('#!AMR'), 'audio'],
];

// Go's DetectContentType answers text/plain when the first 512 bytes hold none of these
// binary-data bytes, or start with a UTF-8/UTF-16 byte-order mark. AGY consults the extension
// only when Go answers application/octet-stream, so for such a head it never does: it reads
// the file as text (no NUL anywhere) or refuses it, and inlines nothing. Probed 2026-11-24:
// a 9.9MB TypeScript `source.ts` is read as text; random bytes named `.ts` are inlined.
const isBinaryByte = (c) => c <= 0x08 || c === 0x0b || (c >= 0x0e && c <= 0x1a) || (c >= 0x1c && c <= 0x1f);
const BYTE_ORDER_MARKS = [
  [0xfe, 0xff],
  [0xff, 0xfe],
  [0xef, 0xbb, 0xbf],
];
const sniffsAsText = (b) => BYTE_ORDER_MARKS.some((bom) => startsWith(b, 0, bom)) || !b.some(isBinaryByte);
const TEXT = 'text';

function startsWith(b, offset, bytes) {
  if (b.length < offset + bytes.length) return false;
  for (let i = 0; i < bytes.length; i += 1) if (b[offset + i] !== bytes[i]) return false;
  return true;
}

// ISO-BMFF (mp4/mov/m4a/heic/avif), RIFF (wav/avi/webp) and AIFF carry their kind in a brand field.
function containerKind(b) {
  if (b.length < 12) return null;
  const tag = ascii(b, 4, 8);
  const brand = ascii(b, 8, 12);
  if (tag === 'ftyp') {
    if (/^(heic|heix|hevc|heim|heis|mif1|msf1|avif|avis)$/.test(brand)) return 'image';
    return /^M4[AB] $/.test(brand) ? 'audio' : 'video';
  }
  const head = ascii(b, 0, 4);
  if (head === 'RIFF') return { WAVE: 'audio', 'AVI ': 'video', WEBP: 'image' }[brand] ?? null;
  if (head === 'FORM' && /^AIF[FC]$/.test(brand)) return 'audio';
  return null;
}

function readHead(absolute) {
  const head = Buffer.alloc(512);
  let fd;
  try {
    fd = openSync(absolute, 'r');
    return head.subarray(0, readSync(fd, head, 0, head.length, 0));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** A media kind; TEXT when the head sniffs as text (the extension then does not matter); or null. */
function sniffContent(absolute) {
  const b = readHead(absolute);
  if (!b) return null;
  const container = containerKind(b);
  if (container) return container;
  for (const [offset, bytes, kind] of SNIFFED_SIGNATURES) if (startsWith(b, offset, bytes)) return kind;
  if (sniffsAsText(b)) return TEXT;
  for (const [offset, bytes, kind] of MARGIN_SIGNATURES) if (startsWith(b, offset, bytes)) return kind;
  if (b.length > 376 && b[0] === 0x47 && b[188] === 0x47 && b[376] === 0x47) return 'video'; // MPEG-TS
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return 'audio'; // MPEG audio / ADTS AAC frame sync
  return null;
}

// AGY's own order: content first; the extension only for a binary head it cannot place.
function mediaKindOf(absolute, mimeTables) {
  const sniffed = sniffContent(absolute);
  if (sniffed === TEXT) return null;
  return sniffed ?? extensionKind(absolute, mimeTables);
}

function ledgerPath(profileHome, conversationId) {
  return join(profileHome, ...LEDGER_DIR, `${conversationId}.json`);
}

// Only a ledger that does not exist yet starts from zero. One that exists but cannot be
// trusted (corrupt JSON, invalid counts, not a regular file) refuses media and is kept as is.
function readLedger(path) {
  let entry;
  try {
    entry = lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!entry) return { bytes: 0, reads: 0 };
  if (!entry.isFile() || entry.isSymbolicLink()) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const { bytes, reads } = parsed;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || !Number.isSafeInteger(reads) || reads < 0) return null;
    return { bytes, reads };
  } catch {
    return null;
  }
}

function writeLedger(path, next) {
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/**
 * Returns null when the target is not an existing media file (the tool decides),
 * otherwise an allow/deny verdict. Allowed reads are charged to the conversation.
 */
export function decideAgyMediaRead({ target, cwd, conversationId, profileHome, mimeTables = SYSTEM_MIME_TABLES }) {
  if (typeof target !== 'string' || !target) return null;
  const absolute = isAbsolute(target) ? target : resolve(typeof cwd === 'string' ? cwd : '/', target);
  let size;
  try {
    const stat = statSync(absolute);
    if (!stat.isFile()) return null;
    size = stat.size;
  } catch {
    return null;
  }
  const kind = mediaKindOf(absolute, mimeTables);
  if (!kind) return null;
  const name = basename(absolute);
  if (size > AGY_MEDIA_FILE_LIMIT_BYTES) {
    return {
      decision: 'deny',
      reason:
        `read_file would inline ${name} (${mb(size)}) into this conversation, and AGY re-uploads every inlined file ` +
        `on every later model call. Per-file media limit is ${mb(AGY_MEDIA_FILE_LIMIT_BYTES)}. ${ALTERNATIVES[kind]}`,
    };
  }
  const tracked =
    typeof conversationId === 'string' &&
    CONVERSATION_ID.test(conversationId) &&
    typeof profileHome === 'string' &&
    profileHome;
  if (!tracked) return { decision: 'allow' };
  const path = ledgerPath(profileHome, conversationId);
  const ledger = readLedger(path);
  if (!ledger) {
    return {
      decision: 'deny',
      reason:
        `the media budget ledger for this conversation exists but cannot be read safely; refusing to inline ${name} ` +
        'rather than resetting the budget. Plain text reads are unaffected; report this so the ledger can be checked.',
    };
  }
  if (ledger.bytes + size > AGY_MEDIA_CONVERSATION_BUDGET_BYTES) {
    return {
      decision: 'deny',
      reason:
        `this conversation already holds ${mb(ledger.bytes)} of inlined media (${ledger.reads} reads); adding ${name} (${mb(size)}) ` +
        `would exceed its ${mb(AGY_MEDIA_CONVERSATION_BUDGET_BYTES)} media budget, and AGY re-uploads all of it on every model call. ` +
        `Write what you have concluded so far into a file and ask for a fresh session to continue; smaller copies use less budget. ${ALTERNATIVES[kind]}`,
    };
  }
  try {
    writeLedger(path, { bytes: ledger.bytes + size, reads: ledger.reads + 1, updatedAt: Date.now() });
  } catch {
    // Budget accounting failure must not open an unbounded path: refuse this read.
    return { decision: 'deny', reason: 'media budget ledger is unavailable; refusing to inline media this turn' };
  }
  return { decision: 'allow' };
}
