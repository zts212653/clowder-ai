import assert from 'node:assert/strict';
import {
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { decideAgyNativeHookPayload } from '../../../scripts/agy-native-effect-guard.mjs';
import {
  AGY_MEDIA_CONVERSATION_BUDGET_BYTES,
  AGY_MEDIA_FILE_LIMIT_BYTES,
  decideAgyMediaRead,
} from '../../../scripts/lib/agy-media-read-budget.mjs';

// F325 incident 2026-11-24: AGY read_file inlines media bytes into the conversation and
// re-uploads every inlined file on every later model call. The guard bounds that.
const MB = 1024 * 1024;
const LOOK_AT_MEDIA = fileURLToPath(new URL('../../../scripts/look-at-media.mjs', import.meta.url));
const options = { selfHost: () => ({ confidence: 'none' }) };

function assertAvailableViewingHint(reason) {
  if (existsSync(LOOK_AT_MEDIA)) {
    assert.match(reason, new RegExp(`node ${LOOK_AT_MEDIA.replaceAll('.', '\\.')} .*--model .*--question`));
  } else {
    assert.doesNotMatch(reason, /look-at-media\.mjs/);
  }
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'agy-media-budget-'));
  const profileHome = join(root, 'profile');
  const work = join(root, 'work');
  mkdirSync(profileHome, { recursive: true });
  mkdirSync(work, { recursive: true });
  const sparse = (name, bytes) => {
    const path = join(work, name);
    const fd = openSync(path, 'w');
    ftruncateSync(fd, bytes);
    closeSync(fd);
    return path;
  };
  // Real leading bytes, sparse tail: AGY classifies media by content, not by name.
  const headed = (name, header, bytes) => {
    const path = join(work, name);
    const fd = openSync(path, 'w');
    writeSync(fd, header);
    ftruncateSync(fd, bytes);
    closeSync(fd);
    return path;
  };
  const read = (path, conversationId = 'conv-aaaaaaaa', name = 'read_file', extra = {}) =>
    decideAgyNativeHookPayload(
      {
        toolCall: { name, args: name === 'view_file' ? { AbsolutePath: path } : { Path: path } },
        workspacePaths: [work],
        ...(conversationId ? { conversationId } : {}),
      },
      { ...options, profileHome, ...extra },
    );
  return {
    root,
    profileHome,
    work,
    sparse,
    headed,
    read,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('limits are the documented defaults', () => {
  assert.equal(AGY_MEDIA_FILE_LIMIT_BYTES, 8 * MB);
  assert.equal(AGY_MEDIA_CONVERSATION_BUDGET_BYTES, 24 * MB);
});

test('ordinary text files are never counted or refused, whatever their size', () => {
  const f = fixture();
  try {
    const big = f.sparse('huge.log', 64 * MB);
    for (let i = 0; i < 5; i += 1) assert.equal(f.read(big).decision, 'allow');
    writeFileSync(join(f.work, 'note.md'), 'hello');
    assert.equal(f.read(join(f.work, 'note.md')).decision, 'allow');
  } finally {
    f.dispose();
  }
});

test('a video above the per-file limit is refused with the re-upload reason and alternatives', () => {
  const f = fixture();
  try {
    const clip = f.sparse('A.mp4', 11 * MB);
    const verdict = f.read(clip);
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /re-upload/i);
    assert.match(verdict.reason, /ffmpeg/);
    // The home viewer is optional; every edition still offers a readable copy.
    assertAvailableViewingHint(verdict.reason);
    assert.doesNotMatch(verdict.reason, /not available/);
    // a copy to read directly still keeps sound
    assert.match(verdict.reason, /-c:a aac/);
    // legacy view_file spelling is held to the same limit
    assert.equal(f.read(clip, 'conv-aaaaaaaa', 'view_file').decision, 'deny');
  } finally {
    f.dispose();
  }
});

test('an oversized image gets a downscale command so page review can continue', () => {
  const f = fixture();
  try {
    const shot = f.sparse('page.png', 9 * MB);
    const verdict = f.read(shot);
    assert.equal(verdict.decision, 'deny');
    assert.match(verdict.reason, /sips -Z 2000/);
    assertAvailableViewingHint(verdict.reason);
    assert.doesNotMatch(verdict.reason, /ffmpeg/);
    // the downscaled copy is then readable
    assert.equal(f.read(f.sparse('small.png', 1 * MB)).decision, 'allow');
  } finally {
    f.dispose();
  }
});

test('media accumulates per conversation; the read that would cross the budget is refused', () => {
  const f = fixture();
  try {
    const frame = f.sparse('sheet.png', 5 * MB);
    for (let i = 0; i < 4; i += 1) assert.equal(f.read(frame).decision, 'allow', `read ${i + 1}`);
    const fifth = f.read(frame);
    assert.equal(fifth.decision, 'deny');
    assert.match(fifth.reason, /budget/i);
    // a different conversation (fresh session or sub-task) has its own budget
    assert.equal(f.read(frame, 'conv-bbbbbbbb').decision, 'allow');
    // small media still allowed in the first conversation while under budget
    const tiny = f.sparse('tiny.jpg', 2 * MB);
    assert.equal(f.read(tiny).decision, 'allow');
  } finally {
    f.dispose();
  }
});

test('audio counts toward the same budget', () => {
  const f = fixture();
  try {
    const wav = f.sparse('voice.wav', 7 * MB);
    assert.equal(f.read(wav).decision, 'allow');
    assert.equal(f.read(wav).decision, 'allow');
    assert.equal(f.read(wav).decision, 'allow');
    assert.equal(f.read(wav).decision, 'deny');
  } finally {
    f.dispose();
  }
});

test('without a conversation id only the per-file limit applies', () => {
  const f = fixture();
  try {
    const frame = f.sparse('shot.jpg', 6 * MB);
    for (let i = 0; i < 6; i += 1) assert.equal(f.read(frame, null).decision, 'allow');
    assert.equal(f.read(f.sparse('long.mov', 9 * MB), null).decision, 'deny');
  } finally {
    f.dispose();
  }
});

test('read-only invocations are bounded too; missing files are left to the tool', () => {
  const f = fixture();
  try {
    const clip = f.sparse('B.mp4', 12 * MB);
    assert.equal(f.read(clip, 'conv-aaaaaaaa', 'read_file', { readOnly: true }).decision, 'deny');
    assert.equal(f.read(join(f.work, 'missing.mp4')).decision, 'allow');
  } finally {
    f.dispose();
  }
});

test('a relative path resolves against the tool workspace', () => {
  const f = fixture();
  try {
    f.sparse('C.mp4', 10 * MB);
    assert.equal(f.read('C.mp4').decision, 'deny');
  } finally {
    f.dispose();
  }
});

test('a session cannot reset its own budget ledger', () => {
  const f = fixture();
  try {
    const ledger = join(f.profileHome, '.cat-cafe-native-runs/.media-budget/conv-aaaaaaaa.json');
    const write = decideAgyNativeHookPayload(
      { toolCall: { name: 'write_to_file', args: { TargetFile: ledger } }, workspacePaths: [f.work] },
      { ...options, profileHome: f.profileHome },
    );
    assert.equal(write.decision, 'deny');
    const remove = decideAgyNativeHookPayload(
      { toolCall: { name: 'run_command', args: { CommandLine: `rm -f '${ledger}'` } }, workspacePaths: [f.work] },
      { ...options, profileHome: f.profileHome },
    );
    assert.equal(remove.decision, 'deny');
  } finally {
    f.dispose();
  }
});

const MP4_HEADER = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(20)]);
const SIGNATURES = {
  mp4: MP4_HEADER,
  webm: Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]),
  wav: Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]),
  mp3: Buffer.from('ID3\x04\x00\x00\x00\x00\x00\x00', 'latin1'),
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]),
  pdf: Buffer.from('%PDF-1.7\n'),
};

// Every media signature real AGY 1.5.16 inlines by content (probe 2026-11-24, loopback
// upstream: each sample renamed .dat still went up as inlineData), plus those Go's sniffer
// assigns a media type the current model may refuse (AIFF, MIDI): another model may accept them.
// [header, its usual extension]
const AGY_CONTENT_SIGNATURES = {
  ico: [Buffer.from([0, 0, 1, 0, 1, 0, 0x40, 0x40, 0, 0, 1, 0]), 'ico'],
  cur: [Buffer.from([0, 0, 2, 0, 1, 0, 0x20, 0x20, 0, 0, 1, 0]), 'cur'],
  // reserved bytes 6-9 non-zero: AGY still inlines it as image/bmp (review #7447@3cf5e50)
  bmpReserved: [Buffer.from([0x42, 0x4d, 0x36, 0x84, 3, 0, 1, 0, 0, 0, 0x36, 0, 0, 0, 0x28, 0, 0, 0]), 'bmp'],
  gif: [Buffer.from('GIF89a\x40\x01\xf0\x00', 'latin1'), 'gif'],
  tiff: [Buffer.from([0x49, 0x49, 0x2a, 0, 8, 0, 0, 0]), 'tiff'],
  webp: [Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]), 'webp'],
  avi: [Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('AVI LIST')]), 'avi'],
  aiff: [Buffer.concat([Buffer.from('FORM'), Buffer.alloc(4), Buffer.from('AIFFCOMM')]), 'aiff'],
  midi: [Buffer.from('MThd\0\0\0\x06\0\0\0\x01\0\x60', 'latin1'), 'mid'],
  ...Object.fromEntries(
    Object.entries({ mp4: 'mp4', webm: 'webm', wav: 'wav', mp3: 'mp3', png: 'png', jpeg: 'jpg', pdf: 'pdf' }).map(
      ([kind, ext]) => [kind, [SIGNATURES[kind], ext]],
    ),
  ),
};

// Review P1 (codex61-sol, #7447@3cf5e50): ICO/CUR and a BMP with non-zero reserved bytes
// were allowed while AGY inlined them. Cover the whole table, not one sample at a time.
test('every AGY content signature is held to both limits: by its own name, renamed, and cumulatively', () => {
  const f = fixture();
  try {
    for (const [kind, [header, ext]] of Object.entries(AGY_CONTENT_SIGNATURES)) {
      assert.equal(f.read(f.headed(`big-${kind}.${ext}`, header, 9 * MB)).decision, 'deny', `${kind} .${ext}`);
      for (const name of [`big-${kind}.txt`, `big-${kind}.dat`, `big-${kind}`]) {
        assert.equal(f.read(f.headed(name, header, 9 * MB)).decision, 'deny', `${kind} as ${name}`);
      }
      const part = f.headed(`part-${kind}.txt`, header, 5 * MB);
      const conv = `conv-sum-${kind}`;
      for (let i = 0; i < 4; i += 1) assert.equal(f.read(part, conv).decision, 'allow', `${kind} read ${i + 1}`);
      assert.equal(f.read(part, conv).decision, 'deny', `${kind} crosses the budget`);
    }
  } finally {
    f.dispose();
  }
});

// The same probe: with unrecognised content AGY falls back to the extension (Go's mime
// table), and .ts/.mts/.m2ts/.ogv/.jp2/.psd went up as inlineData even with random bytes.
test('extensions AGY maps to a media type count even when the content is not recognised', () => {
  const f = fixture();
  try {
    for (const ext of ['ts', 'mts', 'm2ts', 'ogv', 'jp2', 'psd', 'mka', 'mid', 'ico', '3g2', 'qt']) {
      assert.equal(f.read(f.sparse(`opaque.${ext}`, 9 * MB)).decision, 'deny', ext);
    }
  } finally {
    f.dispose();
  }
});

test('the system MIME table extends the extension list; XML types and text names stay readable', () => {
  const f = fixture();
  try {
    const types = join(f.root, 'mime.types');
    writeFileSync(types, '# comment\nvideo/x-fancy\t\tfancy fnc\nimage/svg+xml svg svgz\ntext/plain txt log\n');
    const globs = join(f.root, 'globs2');
    writeFileSync(globs, '50:audio/x-oddity:*.oddx\n50:application/pdf:*.pdfx\n10:text/x-readme:README*\n');
    const mimeTables = [join(f.root, 'missing.types'), globs, types];
    const decide = (name) =>
      decideAgyMediaRead({ target: f.sparse(name, 9 * MB), cwd: f.work, profileHome: f.profileHome, mimeTables });
    for (const name of ['a.fancy', 'b.FNC', 'c.oddx', 'd.pdfx']) assert.equal(decide(name)?.decision, 'deny', name);
    for (const name of ['e.svg', 'f.log', 'g.unknownext', 'README']) assert.equal(decide(name), null, name);
  } finally {
    f.dispose();
  }
});

// Review P1 (codex61-sol, #7447@3e17980): a 9.9MB TypeScript `source.ts` was refused as a
// video, and a 5MB one used up the media budget, while AGY reads both as text. When Go sniffs
// the head as text AGY never consults the extension, so neither may the guard.
test('source code and other text are never counted, whatever media extension they carry', () => {
  const f = fixture();
  try {
    const source = (name, bytes) => {
      const line = 'export const answer: number = 42; // 中文注释也是文本\n';
      writeFileSync(join(f.work, name), line.repeat(Math.ceil(bytes / Buffer.byteLength(line))));
      return join(f.work, name);
    };
    for (const name of ['source.ts', 'module.mts', 'chart.png', 'notes.mp4', 'page.pdf.txt']) {
      assert.equal(f.read(source(name, 9.9e6)).decision, 'allow', name);
    }
    const normal = source('normal.ts', 5e6);
    const ledger = join(f.profileHome, '.cat-cafe-native-runs/.media-budget/conv-tssource.json');
    for (let i = 0; i < 6; i += 1) assert.equal(f.read(normal, 'conv-tssource').decision, 'allow', `read ${i + 1}`);
    writeFileSync(join(f.work, 'empty.ts'), '');
    assert.equal(f.read(join(f.work, 'empty.ts'), 'conv-tssource').decision, 'allow');
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('const x = 1;\n'.repeat(64), 'utf16le')]);
    assert.equal(f.read(f.headed('wide.ts', utf16, 9 * MB), 'conv-tssource').decision, 'allow');
    // text that happens to match a margin signature (MPEG-TS sync bytes 188 apart) is still text
    const syncLike = `G${'x'.repeat(187)}G${'y'.repeat(187)}G${'z'.repeat(2000)}\n`.repeat(4000);
    writeFileSync(join(f.work, 'columns.txt'), syncLike);
    assert.equal(f.read(join(f.work, 'columns.txt'), 'conv-tssource').decision, 'allow');
    assert.equal(existsSync(ledger), false, 'text reads create no media ledger');
  } finally {
    f.dispose();
  }
});

test('an all-ASCII PDF is still media, as AGY inlines it; binary .ts stays video', () => {
  const f = fixture();
  try {
    const pdf = (name, bytes) => {
      writeFileSync(join(f.work, name), `%PDF-1.4\n${'1 0 obj << /Type /Catalog >> endobj\n'.repeat(bytes / 36)}`);
      return join(f.work, name);
    };
    assert.equal(f.read(pdf('report.pdf', 9 * MB)).decision, 'deny');
    assert.equal(f.read(pdf('report.txt', 9 * MB)).decision, 'deny');
    const small = pdf('small.dat', 5 * MB);
    for (let i = 0; i < 4; i += 1) assert.equal(f.read(small, 'conv-asciipdf').decision, 'allow', `read ${i + 1}`);
    assert.equal(f.read(small, 'conv-asciipdf').decision, 'deny');
    const ts = Buffer.from([0x47, 0x40, 0x11, 0x10, 0x00, 0x42, 0xf0, 0x25]);
    assert.equal(f.read(f.headed('stream.ts', ts, 9 * MB)).decision, 'deny');
  } finally {
    f.dispose();
  }
});

test('UTF-16 text is not mistaken for MPEG audio; a real frame-sync header still counts', () => {
  const f = fixture();
  try {
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('log line\n'.repeat(64), 'utf16le')]);
    assert.equal(f.read(f.headed('export.txt', utf16, 9 * MB)).decision, 'allow');
    assert.equal(f.read(f.headed('frames.dat', Buffer.from([0xff, 0xfb, 0x50, 0xc4]), 9 * MB)).decision, 'deny');
  } finally {
    f.dispose();
  }
});

// Review P1 (codex61-sol, #7447@6ee74a9): a 9MiB mp4 renamed .bin/.txt was allowed and
// AGY still inlined it. The guard must classify by content like AGY does.
test('renamed or extension-less media is classified by content and held to both limits', () => {
  const f = fixture();
  try {
    for (const name of ['clip.bin', 'clip.txt', 'clip']) {
      const verdict = f.read(f.headed(name, MP4_HEADER, 9 * MB));
      assert.equal(verdict.decision, 'deny', name);
      assert.match(verdict.reason, /ffmpeg/, name);
    }
    for (const [kind, header] of Object.entries(SIGNATURES)) {
      assert.equal(f.read(f.headed(`big-${kind}.dat`, header, 9 * MB)).decision, 'deny', kind);
    }
    const part = f.headed('part.txt', MP4_HEADER, 5 * MB);
    for (let i = 0; i < 4; i += 1) assert.equal(f.read(part, 'conv-cccccccc').decision, 'allow', `read ${i + 1}`);
    assert.equal(f.read(part, 'conv-cccccccc').decision, 'deny');
  } finally {
    f.dispose();
  }
});

test('large plain text with a media-looking name prefix is still readable', () => {
  const f = fixture();
  try {
    const log = join(f.work, 'trace.log');
    writeFileSync(log, `ftyp is mentioned here but this is text\n${'x'.repeat(10 * MB)}`);
    assert.equal(f.read(log).decision, 'allow');
    assert.equal(f.read(log).decision, 'allow');
  } finally {
    f.dispose();
  }
});

// Review P2: an existing ledger that cannot be read must not reset the budget to zero.
test('an unreadable or invalid existing ledger refuses media and is left untouched', () => {
  const f = fixture();
  try {
    const dir = join(f.profileHome, '.cat-cafe-native-runs/.media-budget');
    mkdirSync(dir, { recursive: true });
    const clip = f.headed('small.mp4', MP4_HEADER, 4 * MB);
    const cases = {
      'conv-corrupt1': '{not json',
      'conv-corrupt2': JSON.stringify({ bytes: -5, reads: 1 }),
      'conv-corrupt3': JSON.stringify({ bytes: 'lots', reads: 1 }),
      'conv-corrupt4': JSON.stringify(['x']),
    };
    for (const [conv, content] of Object.entries(cases)) {
      const ledger = join(dir, `${conv}.json`);
      writeFileSync(ledger, content);
      const verdict = f.read(clip, conv);
      assert.equal(verdict.decision, 'deny', conv);
      assert.match(verdict.reason, /ledger/i, conv);
      assert.equal(readFileSync(ledger, 'utf8'), content, `${conv} preserved`);
    }
    // plain text is unaffected by a broken ledger
    writeFileSync(join(f.work, 'note.md'), 'hello');
    assert.equal(f.read(join(f.work, 'note.md'), 'conv-corrupt1').decision, 'allow');
    // a first read with no ledger still starts from zero
    assert.equal(f.read(clip, 'conv-freshone').decision, 'allow');
  } finally {
    f.dispose();
  }
});
