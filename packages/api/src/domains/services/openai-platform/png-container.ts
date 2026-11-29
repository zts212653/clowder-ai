import { crc32 } from 'node:zlib';
import { type DecodeBudget, hasValidImageData, newDecodeBudget, type PngHeader } from './png-image-data.js';

const SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// Allowed bit depths per colour type (PNG 1.2 table 11.1).
const BIT_DEPTHS: Readonly<Record<number, readonly number[]>> = {
  0: [1, 2, 4, 8, 16],
  2: [8, 16],
  3: [1, 2, 4, 8],
  4: [8, 16],
  6: [8, 16],
};
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
// A real image has a handful of chunks plus IDATs of a few KiB each; this is generous for a 48 MiB file and keeps
// what the walk holds, and the work it does, bounded however many empty chunks a body packs in.
const MAX_CHUNKS = 65_536;
// The only critical chunks PNG defines. A decoder must refuse a file with any other.
const CRITICAL = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND']);

/** Standard Base64 that is exactly what its bytes encode to: no wrapping, URL-safe letters, stray padding or slack bits. */
export function decodeStrictBase64(text: string): Buffer | null {
  if (!text || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/u.test(text)) return null;
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0;
  // After padding the last character may use only the bits the bytes need: two spare bits after one '=', four after two.
  if (padding && ALPHABET.indexOf(text.charAt(text.length - padding - 1)) & (padding === 1 ? 0b11 : 0b1111))
    return null;
  return Buffer.from(text, 'base64');
}

function readHeader(data: Buffer): PngHeader | null {
  if (data.length !== 13) return null;
  const header = {
    width: data.readUInt32BE(0),
    height: data.readUInt32BE(4),
    depth: data[8] ?? 0,
    color: data[9] ?? 0,
    interlace: data[12] ?? 0,
  };
  const valid =
    header.width > 0 &&
    header.height > 0 &&
    header.width <= 0x7fffffff &&
    header.height <= 0x7fffffff &&
    (BIT_DEPTHS[header.color] ?? []).includes(header.depth) &&
    data[10] === 0 &&
    data[11] === 0 &&
    header.interlace <= 1;
  return valid ? header : null;
}

/** A palette is whole RGB entries, at most what the bit depth can index, and only where the colour type has one. */
function validPalette(header: PngHeader, length: number): boolean {
  if (header.color === 0 || header.color === 4 || length === 0 || length % 3 !== 0) return false;
  return length / 3 <= (header.color === 3 ? Math.min(256, 2 ** header.depth) : 256);
}

interface Chunk {
  type: string;
  body: Buffer;
}

/** Every chunk in order, or null when one is wrong, the file ends inside one, or there are more than MAX_CHUNKS. */
function readChunks(bytes: Buffer): Chunk[] | null {
  const chunks: Chunk[] = [];
  let offset = SIGNATURE.length;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length || chunks.length >= MAX_CHUNKS) return null;
    const length = bytes.readUInt32BE(offset);
    const end = offset + 12 + length;
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    // Four letters; the third, reserved for later versions, is upper case.
    if (length > 0x7fffffff || end > bytes.length || !/^[A-Za-z]{2}[A-Z][A-Za-z]$/u.test(type)) return null;
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) return null;
    chunks.push({ type, body: bytes.subarray(offset + 8, end - 4) });
    offset = end;
  }
  return chunks;
}

const isUnknownCritical = (type: string) => (type.charCodeAt(0) & 0x20) === 0 && !CRITICAL.has(type);

/** The chunks between IHDR and IEND: nothing critical PNG does not define, one run of IDAT, the palette where it belongs. */
function middleChunksFit(middle: Chunk[], header: PngHeader): boolean {
  const types = middle.map((chunk) => chunk.type);
  if (types.some((type) => type === 'IHDR' || type === 'IEND' || isUnknownCritical(type))) return false;
  const firstData = types.indexOf('IDAT');
  const lastData = types.lastIndexOf('IDAT');
  if (firstData < 0 || types.slice(firstData, lastData + 1).some((type) => type !== 'IDAT')) return false;
  const [palette, ...more] = middle.filter((chunk) => chunk.type === 'PLTE');
  if (more.length) return false;
  if (palette && (middle.indexOf(palette) > firstData || !validPalette(header, palette.body.length))) return false;
  return header.color !== 3 || palette !== undefined;
}

/**
 * A complete PNG a decoder would take: signature, IHDR first, no critical chunk PNG does not define, one run of IDAT
 * that inflates to exactly the image IHDR describes, the palette the colour type needs before it, IEND last, every
 * length and checksum right, and nothing after IEND. Pixel semantics (palette indices, transparency) are not checked.
 */
export function isCompletePng(bytes: Buffer, budget: DecodeBudget = newDecodeBudget()): boolean {
  if (bytes.length < SIGNATURE.length + 25 + 12 || !bytes.subarray(0, SIGNATURE.length).equals(SIGNATURE)) return false;
  const chunks = readChunks(bytes);
  const first = chunks?.[0];
  const last = chunks?.at(-1);
  if (!chunks || first?.type !== 'IHDR' || last?.type !== 'IEND' || last.body.length !== 0) return false;
  const header = readHeader(first.body);
  if (!header || !middleChunksFit(chunks.slice(1, -1), header)) return false;
  const compressed = Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.body));
  return hasValidImageData(header, compressed, budget);
}

/** The decoded bytes of `text` when it is strict Base64 of a complete PNG, otherwise null. */
export function decodeCompletePng(text: string, budget?: DecodeBudget): Buffer | null {
  const bytes = decodeStrictBase64(text);
  return bytes && isCompletePng(bytes, budget) ? bytes : null;
}
