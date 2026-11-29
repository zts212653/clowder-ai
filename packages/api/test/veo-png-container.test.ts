import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { serializeWithMask } from '../src/domains/services/openai-platform/json-image-scan.js';
import {
  decodeCompletePng,
  decodeStrictBase64,
  isCompletePng,
} from '../src/domains/services/openai-platform/png-container.js';
import { newDecodeBudget } from '../src/domains/services/openai-platform/png-image-data.js';
import {
  veoImageLocator,
  verifiedVeoImages,
  verifiedVeoImagesInEnvelope,
} from '../src/domains/services/openai-platform/veo-image-role.js';
import {
  completePng,
  greyPng,
  idatChunk,
  ihdrChunk,
  PNG_SIGNATURE,
  pngChunk,
  pngOf,
  scanlines,
} from './helpers/png-fixture.js';

function header(patch: (data: Buffer) => void) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(2, 0);
  data.writeUInt32BE(2, 4);
  data.set([8, 6, 0, 0, 0], 8);
  patch(data);
  return pngChunk('IHDR', data);
}
const raw = scanlines(2, 8);
const idat = idatChunk(raw);
const end = pngChunk('IEND');
const build = (...chunks: Buffer[]) => Buffer.concat([PNG_SIGNATURE, ...chunks]);

test('Base64 must be exactly what its bytes encode to', () => {
  assert.deepEqual(decodeStrictBase64('AAECAw=='), Buffer.from([0, 1, 2, 3]));
  assert.deepEqual(decodeStrictBase64('AAEC'), Buffer.from([0, 1, 2]));
  assert.deepEqual(decodeStrictBase64('AAE='), Buffer.from([0, 1]));
  // "AAECAx==" and "AAF=" decode to the same bytes as the lines above but their slack bits are not zero, so they are
  // not the encoder's text.
  for (const text of [
    '',
    'AAECAx==',
    'AAF=',
    'AAECAw',
    'AAECAw===',
    'AAEC\nAw==',
    'AAEC-w==',
    'AA ECAw==',
    'AAECAw==\n',
    '=AAE',
    'AA=E',
  ])
    assert.equal(decodeStrictBase64(text), null, JSON.stringify(text));
});

test('a complete container is accepted, in one or several data chunks, with ancillary chunks around them', () => {
  assert.equal(isCompletePng(completePng()), true);
  assert.equal(isCompletePng(completePng({ width: 7, height: 3 })), true);
  const stream = deflateSync(raw);
  const split = build(
    header(() => {}),
    pngChunk('tEXt', Buffer.from('a\0b')),
    pngChunk('IDAT', stream.subarray(0, 5)),
    pngChunk('IDAT', stream.subarray(5)),
    end,
  );
  assert.equal(isCompletePng(split), true);
  assert.deepEqual(decodeCompletePng(completePng().toString('base64')), completePng());
});

test('every way a container can be incomplete or inconsistent is refused', () => {
  const ok = completePng();
  const mutate = (patch: (bytes: Buffer) => void) => {
    const copy = Buffer.from(ok);
    patch(copy);
    return copy;
  };
  const cases: Record<string, Buffer> = {
    empty: Buffer.alloc(0),
    'signature only': Buffer.from(PNG_SIGNATURE),
    'wrong signature': mutate((b) => {
      b[1] = 0x51;
    }),
    'header checksum': mutate((b) => {
      b[30] ^= 1;
    }),
    'end checksum': mutate((b) => {
      b[b.length - 1] ^= 1;
    }),
    'no end chunk': ok.subarray(0, ok.length - 12),
    'cut inside a chunk': ok.subarray(0, ok.length - 5),
    'bytes after the end': Buffer.concat([ok, Buffer.from([0])]),
    'a second end chunk': Buffer.concat([ok, end]),
    'no data chunk': build(
      header(() => {}),
      end,
    ),
    'header not first': build(
      pngChunk('tEXt', Buffer.from('a')),
      header(() => {}),
      idat,
      end,
    ),
    'header twice': build(
      header(() => {}),
      header(() => {}),
      idat,
      end,
    ),
    'data interrupted': build(
      header(() => {}),
      idat,
      pngChunk('tEXt', Buffer.from('a')),
      idat,
      end,
    ),
    'end chunk with data': build(
      header(() => {}),
      idat,
      pngChunk('IEND', Buffer.from([1])),
    ),
    'zero width': build(
      header((d) => d.writeUInt32BE(0, 0)),
      idat,
      end,
    ),
    'zero height': build(
      header((d) => d.writeUInt32BE(0, 4)),
      idat,
      end,
    ),
    'bit depth the colour type forbids': build(
      header((d) => d.set([16, 3], 8)),
      idat,
      end,
    ),
    'unknown colour type': build(
      header((d) => d.set([8, 5], 8)),
      idat,
      end,
    ),
    'unknown compression': build(
      header((d) => d.writeUInt8(1, 10)),
      idat,
      end,
    ),
    'unknown filter': build(
      header((d) => d.writeUInt8(1, 11)),
      idat,
      end,
    ),
    'unknown interlace': build(
      header((d) => d.writeUInt8(2, 12)),
      idat,
      end,
    ),
    'short header': build(pngChunk('IHDR', Buffer.alloc(12)), idat, end),
    'chunk type not letters': build(
      header(() => {}),
      pngChunk('ab1d', Buffer.from('a')),
      idat,
      end,
    ),
    'length beyond the buffer': mutate((b) => b.writeUInt32BE(b.length, 33)),
    'length beyond the format limit': mutate((b) => b.writeUInt32BE(0x80000000, 33)),
  };
  for (const [name, bytes] of Object.entries(cases)) assert.equal(isCompletePng(bytes), false, name);
});

test('the masked serialization is byte for byte what JSON.stringify sends', () => {
  const values: unknown[] = [
    { instances: [{ prompt: '静かな湖   "quoted" \\ \n', image: { bytesBase64Encoded: 'AAAA' } }] },
    { 2: 'x', b: [1, 1.5, -0, 1e21, true, null, [], {}], a: { '': '' } },
    JSON.parse('{"__proto__":{"k":"v"},"é":"\\ud83d\\ude00","lone":"\\ud800"}'),
    [[[]], 'x'],
    'text',
    7,
    null,
  ];
  for (const value of values) {
    const sent = JSON.stringify(value);
    assert.equal(serializeWithMask(JSON.parse(sent)).text, sent);
  }
});

test('a masked leaf becomes an empty string and every span is in bytes of the text returned', () => {
  const root = { a: '日本', b: 'secret-looking', c: ['x'] };
  const { text, spans } = serializeWithMask(root, new Set([JSON.stringify(['b'])]));
  assert.equal(text, '{"a":"日本","b":"","c":["x"]}');
  const bytes = Buffer.from(text);
  for (const span of spans) {
    const leaf = bytes.subarray(span.start, span.end).toString();
    assert.match(leaf, /^".*"$/u, JSON.stringify(span.pointer));
  }
  assert.deepEqual(
    spans.map((s) => s.pointer),
    [['a'], ['b'], ['c', 0]],
  );
});

const VEO = '/v1/projects/p1/locations/us-central1/publishers/google/models/veo-3.1-fixture:predictLongRunning';
const image = (bytes: Buffer) => ({ image: { bytesBase64Encoded: bytes.toString('base64') } });

test('the role needs a Google account and the Veo long-running coordinate, nothing near it', () => {
  const granted = (provider: 'google' | 'openai' | undefined, method: string, path: string) =>
    veoImageLocator(provider, method, path) !== undefined;
  assert.equal(granted('google', 'POST', VEO), true);
  assert.equal(granted('google', 'POST', `${VEO}?alt=sse`), true);
  assert.equal(
    granted('google', 'POST', '/v1beta1/publishers/google/models/veo-2.0-generate-001:predictLongRunning'),
    true,
  );
  for (const [provider, method, path] of [
    ['openai', 'POST', VEO],
    [undefined, 'POST', VEO],
    ['google', 'GET', VEO],
    ['google', 'POST', VEO.replace('predictLongRunning', 'predict')],
    ['google', 'POST', VEO.replace('veo-3.1-fixture', 'imagen-4')],
    ['google', 'POST', VEO.replace('veo-3.1-fixture', 'xveo-3')],
    ['google', 'POST', VEO.replace('publishers/google', 'publishers/other')],
    ['google', 'POST', `${VEO}/more`],
    ['google', 'POST', `/other${VEO}`],
    ['google', 'POST', VEO.replace('/v1/', '/v2/')],
  ] as const)
    assert.equal(granted(provider, method, path), false, `${provider} ${method} ${path}`);
});

test('only instances[n].image.bytesBase64Encoded holding a complete PNG is verified, each instance on its own', () => {
  const good = completePng();
  const found = verifiedVeoImages({
    instances: [
      { image: { bytesBase64Encoded: 'not a png' } },
      image(good),
      { lastFrame: image(good).image, referenceImages: [image(good)] },
      { image: { bytesBase64Encoded: 7 } },
      image(completePng({ width: 3 })),
    ],
  });
  assert.deepEqual(
    found.map((entry) => entry.pointer),
    [
      ['instances', 1, 'image', 'bytesBase64Encoded'],
      ['instances', 4, 'image', 'bytesBase64Encoded'],
    ],
  );
  assert.deepEqual(found[0]?.bytes, good);
  for (const body of [
    null,
    'x',
    [],
    {},
    { instances: 'x' },
    { instances: { 0: image(good) } },
    { instances: [null, 3, []] },
  ])
    assert.deepEqual(verifiedVeoImages(body), [], JSON.stringify(body));
});

test('the pre-read of a request file checks the coordinate and structure and names fields from the file root', () => {
  const good = completePng();
  const envelope = (request: object) => ({ accountRef: 'a', request });
  const body = { instances: [image(good)] };
  assert.deepEqual(
    verifiedVeoImagesInEnvelope(envelope({ method: 'POST', path: VEO, body })).map((entry) => entry.pointer),
    [['request', 'body', 'instances', 0, 'image', 'bytesBase64Encoded']],
  );
  for (const request of [
    { method: 'GET', path: VEO, body },
    { method: 'POST', path: VEO.replace('veo-', 'imagen-'), body },
    { method: 'POST', body },
    { path: VEO, body },
  ])
    assert.deepEqual(verifiedVeoImagesInEnvelope(envelope(request)), []);
  assert.deepEqual(verifiedVeoImagesInEnvelope(null), []);
  assert.deepEqual(verifiedVeoImagesInEnvelope({ request: 'x' }), []);
});

const decodes = async (bytes: Buffer) => {
  try {
    await sharp(bytes).raw().toBuffer();
    return true;
  } catch {
    return false;
  }
};
const plte = (entries: number) => pngChunk('PLTE', Buffer.alloc(entries * 3, 1));
const row = (filter: number, ...bytes: number[]) => Buffer.from([filter, ...bytes]);
const imageOf = (options: Parameters<typeof ihdrChunk>[0], raw: Buffer, ...between: Buffer[]) =>
  pngOf(ihdrChunk(options), ...between, idatChunk(raw), end);

// Each entry: the file, then whether a real decoder (sharp) takes it.
const REAL: Record<string, Buffer> = {
  'RGBA 8-bit': completePng(),
  'RGB 16-bit': imageOf({ width: 1, height: 1, depth: 16, color: 2 }, row(0, 0, 1, 0, 2, 0, 3)),
  'greyscale 1-bit, two bytes a row': imageOf({ width: 9, height: 1, depth: 1, color: 0 }, row(0, 0xff, 0x80)),
  'greyscale with alpha 16-bit': imageOf({ width: 1, height: 1, depth: 16, color: 4 }, row(0, 0, 1, 0, 2)),
  'indexed 8-bit with its palette': imageOf({ width: 2, height: 1, depth: 8, color: 3 }, row(0, 0, 1), plte(2)),
  'indexed 4-bit with a full palette': imageOf({ width: 1, height: 1, depth: 4, color: 3 }, row(0, 0x10), plte(16)),
  'RGB with an optional suggested palette': imageOf(
    { width: 1, height: 1, depth: 8, color: 2 },
    row(0, 1, 2, 3),
    plte(4),
  ),
  'every filter type': imageOf(
    { width: 1, height: 4, depth: 8, color: 0 },
    Buffer.concat([0, 1, 2, 3].map((f) => row(f, 5))),
  ),
  'adaptive Paeth': imageOf({ width: 1, height: 1, depth: 8, color: 0 }, row(4, 5)),
  'interlaced 2x2 (passes 1, 6 and 7)': imageOf(
    { width: 2, height: 2, depth: 8, color: 0, interlace: 1 },
    Buffer.concat([row(0, 1), row(0, 2), row(0, 3, 4)]),
  ),
  'ancillary chunks of any kind and size': imageOf(
    { width: 1, height: 1, depth: 8, color: 0 },
    row(0, 7),
    pngChunk('gAMA', Buffer.from([1])),
    pngChunk('abCd', Buffer.from('x')),
    pngChunk('caBX', Buffer.alloc(300)),
  ),
};
// Files no decoder would take, though every length and checksum is right.
const interrupted = deflateSync(scanlines(2, 8));
const BROKEN: Record<string, Buffer> = {
  'one compressed stream cut in two by another chunk': pngOf(
    ihdrChunk(),
    pngChunk('IDAT', interrupted.subarray(0, 5)),
    pngChunk('tEXt', Buffer.from('a\0b')),
    pngChunk('IDAT', interrupted.subarray(5)),
    pngChunk('IEND'),
  ),
  'an empty data chunk': pngOf(ihdrChunk(), pngChunk('IDAT'), end),
  'a compressed stream that ends early': imageOf({}, scanlines(1, 8)),
  'a compressed stream that is not zlib': pngOf(ihdrChunk(), pngChunk('IDAT', Buffer.from('not a zlib stream')), end),
  'a filter type of 9': imageOf({}, scanlines(2, 8, 9)),
  'an indexed image without its palette': imageOf({ width: 2, height: 2, depth: 8, color: 3 }, scanlines(2, 2)),
  'a palette after the image data': pngOf(
    ihdrChunk({ width: 1, height: 1, depth: 8, color: 3 }),
    idatChunk(row(0, 0)),
    plte(2),
    end,
  ),
  'a palette with no entries': imageOf({ width: 1, height: 1, depth: 8, color: 3 }, row(0, 0), plte(0)),
  'a palette of 257 entries': imageOf({ width: 1, height: 1, depth: 8, color: 3 }, row(0, 0), plte(257)),
  'a palette that is not whole entries': imageOf(
    { width: 1, height: 1, depth: 8, color: 3 },
    row(0, 0),
    pngChunk('PLTE', Buffer.alloc(4)),
  ),
  'a 4-bit palette of 17 entries': imageOf({ width: 1, height: 1, depth: 4, color: 3 }, row(0, 0), plte(17)),
  'a critical chunk nobody defined': imageOf({}, scanlines(2, 8), pngChunk('ABCD', Buffer.from('x'))),
  'interlaced data written as plain rows': imageOf(
    { width: 2, height: 2, depth: 8, color: 0, interlace: 1 },
    Buffer.concat([row(0, 1, 2), row(0, 3, 4)]),
  ),
};
// Odd but taken by a decoder: still not accepted here, because a refusal only means the old text scan applies.
const STRICTER: Record<string, Buffer> = {
  'more image data than the header describes': imageOf({}, scanlines(3, 8)),
  'bytes after the compressed stream inside the data chunk': pngOf(
    ihdrChunk(),
    pngChunk('IDAT', Buffer.concat([deflateSync(scanlines(2, 8)), Buffer.from('trailing')])),
    end,
  ),
  'a palette on a greyscale image': imageOf({ width: 1, height: 1, depth: 8, color: 0 }, row(0, 7), plte(2)),
  'a palette twice': imageOf({ width: 1, height: 1, depth: 8, color: 3 }, row(0, 0), plte(2), plte(2)),
  'a chunk name with its reserved bit set': imageOf({}, scanlines(2, 8), pngChunk('abcd', Buffer.from('x'))),
  'an image far larger than any request could carry': pngOf(
    ihdrChunk({ width: 40_000, height: 40_000 }),
    idatChunk(scanlines(2, 8)),
    end,
  ),
};

test('a file is accepted exactly when a real decoder takes it and every structural rule holds', async () => {
  for (const [name, bytes] of Object.entries(REAL)) {
    assert.equal(await decodes(bytes), true, `the fixture itself must decode: ${name}`);
    assert.equal(isCompletePng(bytes), true, name);
  }
  for (const [name, bytes] of Object.entries(BROKEN)) {
    assert.equal(await decodes(bytes), false, `a decoder must refuse the fixture: ${name}`);
    assert.equal(isCompletePng(bytes), false, name);
  }
  for (const [name, bytes] of Object.entries(STRICTER)) assert.equal(isCompletePng(bytes), false, name);
});

test('an image whose stream is valid but decodes past the bound is refused, not expanded', () => {
  // 1-bit greyscale, 2^20 columns by 1025 rows: 131,073 bytes a row, 134,356,... bytes in all, just over 128 MiB.
  const columns = 2 ** 20;
  const rows = 1025;
  const stream = pngOf(
    ihdrChunk({ width: columns, height: rows, depth: 1, color: 0 }),
    idatChunk(scanlines(rows, columns / 8)),
    end,
  );
  assert.ok(stream.length < 1024 * 1024, 'the file itself is small: the size is all in what it would decode to');
  assert.equal(isCompletePng(stream), false);
  // The same shape within the bound is a normal image.
  const within = pngOf(
    ihdrChunk({ width: columns, height: 1000, depth: 1, color: 0 }),
    idatChunk(scanlines(1000, columns / 8)),
    end,
  );
  assert.equal(isCompletePng(within), true);
});

test('a file with more chunks than any real image needs is not verified, and the walk stays bounded', () => {
  const small = pngChunk('prVt');
  const withChunks = (total: number) => {
    // IHDR, IDAT and IEND are three of the chunks.
    const many = Buffer.alloc(small.length * (total - 3));
    many.fill(small);
    return pngOf(ihdrChunk(), many, idat, end);
  };
  assert.equal(isCompletePng(withChunks(65_536)), true);
  assert.equal(isCompletePng(withChunks(65_537)), false);
  assert.equal(isCompletePng(withChunks(2_000_000)), false);
});

test('a request spends one decoded-size budget across its images; the one that would overspend is not verified', () => {
  // 1-bit greyscale, 2^19 columns by 768 rows: 48 MiB decoded, a few KiB on the wire.
  const big = greyPng({ width: 2 ** 19, height: 768 });
  assert.ok(big.length < 64 * 1024);
  const body = { instances: [image(big), image(big), image(big)] };
  assert.deepEqual(
    verifiedVeoImages(body).map((entry) => entry.pointer[1]),
    [0, 1],
    'two fit in 128 MiB, the third would be 144 MiB',
  );
  // Another request gets its own budget, and an image that failed structurally spends nothing.
  assert.equal(verifiedVeoImages({ instances: [image(big)] }).length, 1);
  assert.deepEqual(
    verifiedVeoImages({ instances: [{ image: { bytesBase64Encoded: 'AAAA' } }, image(big), image(big)] }).map(
      (entry) => entry.pointer[1],
    ),
    [1, 2],
  );
  const budget = newDecodeBudget();
  assert.equal(isCompletePng(big, budget), true);
  assert.equal(budget.remaining, 128 * 1024 * 1024 - 768 * (1 + 2 ** 16));
});
