import { deflateSync } from 'node:zlib';

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

export function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** @param {string} type @param {Buffer} [data] */
export function pngChunk(type, data = Buffer.alloc(0)) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

/** @param {{ width?: number, height?: number, depth?: number, color?: number, interlace?: number }} [options] */
export function ihdrChunk({ width = 2, height = 2, depth = 8, color = 6, interlace = 0 } = {}) {
  const data = Buffer.alloc(13);
  data.writeUInt32BE(width, 0);
  data.writeUInt32BE(height, 4);
  data.set([depth, color, 0, 0, interlace], 8);
  return pngChunk('IHDR', data);
}

/** @param {Buffer} raw scanlines, each led by its filter byte */
export function idatChunk(raw) {
  return pngChunk('IDAT', deflateSync(raw));
}

/** @param {...Buffer} chunks */
export function pngOf(...chunks) {
  return Buffer.concat([PNG_SIGNATURE, ...chunks]);
}

/** `count` scanlines of `bytes` bytes, each led by `filter`. */
export function scanlines(count, bytes, filter = 0) {
  return Buffer.concat(
    Array.from({ length: count }, () => Buffer.concat([Buffer.from([filter]), Buffer.alloc(bytes, 0x7f)])),
  );
}

/**
 * A complete 2x2 RGBA image by default. `extra` chunks sit between IHDR and IDAT.
 * @param {{ extra?: Buffer[], width?: number, height?: number }} [options]
 */
export function completePng({ extra = [], width = 2, height = 2 } = {}) {
  return pngOf(ihdrChunk({ width, height }), ...extra, idatChunk(scanlines(height, width * 4)), pngChunk('IEND'));
}

/**
 * A greyscale image of `width` x `height` at `depth` bits, all one value: a few KiB on the wire however large it
 * decodes to. `extra` chunks sit between IHDR and IDAT.
 * @param {{ width: number, height: number, depth?: number, extra?: Buffer[] }} options
 */
export function greyPng({ width, height, depth = 1, extra = [] }) {
  return pngOf(
    ihdrChunk({ width, height, depth, color: 0 }),
    ...extra,
    idatChunk(scanlines(height, Math.ceil((width * depth) / 8))),
    pngChunk('IEND'),
  );
}

/** Assembled at run time so this source never contains a credential-shaped literal. */
export function keyShapedText() {
  return ['AI', 'za', 'Xk3Pq9Lm2Nv7Rt4Sw8Yb1Cd6Ef0Gh5Jz2Ak'].join('');
}

const FIRST_CHUNK_DATA_OFFSET = PNG_SIGNATURE.length + 25 + 8;

/**
 * A valid PNG whose Base64 text spells `text` while its raw bytes do not: the embedded bytes are the decoded text,
 * placed on a three-byte boundary of the file so the encoder reproduces the text verbatim. `build` receives the
 * chunk that carries it, to sit right after IHDR, and returns the whole file.
 */
export function pngWhoseBase64Spells(
  text = keyShapedText(),
  build = (/** @type {Buffer[]} */ extra) => completePng({ extra }),
) {
  const padding = (3 - (FIRST_CHUNK_DATA_OFFSET % 3)) % 3;
  const embedded = Buffer.concat([Buffer.alloc(padding), Buffer.from(text, 'base64')]);
  return build([pngChunk('prVt', embedded)]);
}

/** A valid PNG that carries `text` verbatim as bytes, e.g. a credential pasted into image metadata. */
export function pngCarryingText(text) {
  return completePng({ extra: [pngChunk('tEXt', Buffer.from(`Comment\0${text}`, 'latin1'))] });
}
