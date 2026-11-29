import { inflateSync } from 'node:zlib';

export interface PngHeader {
  width: number;
  height: number;
  depth: number;
  color: number;
  interlace: number;
}

const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
// Adam7 passes: first column, first row, column step, row step.
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;
/** The most scanline data one request may inflate in all, across every image in it. */
export const MAX_DECODED_IMAGE_BYTES = 128 * 1024 * 1024;

/** What is left to inflate for one request. Each image spends its declared size before it is inflated. */
export interface DecodeBudget {
  remaining: number;
}
export const newDecodeBudget = (): DecodeBudget => ({ remaining: MAX_DECODED_IMAGE_BYTES });

/** Scanline groups as [rows, bytes per row with its filter byte]; null when the image would exceed `limit`. */
function scanlineGroups(header: PngHeader, limit: number): Array<[number, number]> | null {
  const bitsPerPixel = header.depth * (CHANNELS[header.color] ?? 0);
  const passes = header.interlace
    ? ADAM7.map(([x, y, dx, dy]) => [Math.ceil((header.width - x) / dx), Math.ceil((header.height - y) / dy)])
    : [[header.width, header.height]];
  const groups = passes
    .filter(([columns, rows]) => columns > 0 && rows > 0)
    .map(([columns, rows]): [number, number] => [rows, 1 + Math.ceil((columns * bitsPerPixel) / 8)]);
  const total = groups.reduce((sum, [rows, bytes]) => sum + rows * bytes, 0);
  return total <= limit ? groups : null;
}

/**
 * The concatenated IDAT data is one complete zlib stream that fills the image the header describes, exactly: nothing
 * short, nothing left over inside the chunk, every scanline led by a filter type PNG defines. Inflating is bounded by
 * the declared size, which is also spent from the request's budget first: a hostile header, a compression bomb or many
 * heavily compressed images are refused instead of expanded.
 */
export function hasValidImageData(header: PngHeader, compressed: Buffer, budget: DecodeBudget): boolean {
  const groups = scanlineGroups(header, budget.remaining);
  if (!groups) return false;
  const expected = groups.reduce((sum, [rows, bytes]) => sum + rows * bytes, 0);
  budget.remaining -= expected;
  let inflated: { buffer: Buffer; engine: { bytesWritten: number } };
  try {
    inflated = inflateSync(compressed, { info: true, maxOutputLength: expected }) as unknown as typeof inflated;
  } catch {
    return false;
  }
  if (inflated.buffer.length !== expected || inflated.engine.bytesWritten !== compressed.length) return false;
  let offset = 0;
  for (const [rows, bytes] of groups)
    for (let row = 0; row < rows; row++, offset += bytes) if ((inflated.buffer[offset] ?? 255) > 4) return false;
  return true;
}
