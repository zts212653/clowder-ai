import { assertSecretFree } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { assertCredentialsAbsent, assertPatternFree } from './secret-admission.js';

export type Pointer = ReadonlyArray<string | number>;
/** A string leaf the caller verified to be an encoded image, with the bytes it decodes to. */
export interface VerifiedImage {
  pointer: Pointer;
  bytes: Buffer;
}
export type ImageLocator = (root: unknown) => VerifiedImage[];
interface Span {
  pointer: Pointer;
  start: number;
  end: number;
}

/**
 * JSON.stringify of `root`, except that each string leaf named in `masked` becomes an empty string. `spans` give the
 * UTF-8 byte range of every string leaf in the text returned, the unit the scanner reports its offsets in.
 */
export function serializeWithMask(root: unknown, masked: ReadonlySet<string> = new Set()) {
  const parts: string[] = [];
  const spans: Span[] = [];
  let bytes = 0;
  const push = (piece: string) => {
    parts.push(piece);
    bytes += Buffer.byteLength(piece);
  };
  const walk = (value: unknown, pointer: Pointer): void => {
    if (typeof value === 'string') {
      const json = masked.has(JSON.stringify(pointer)) ? '""' : JSON.stringify(value);
      spans.push({ pointer, start: bytes, end: bytes + Buffer.byteLength(json) });
      push(json);
    } else if (Array.isArray(value)) {
      push('[');
      value.forEach((item, index) => {
        if (index) push(',');
        walk(item, [...pointer, index]);
      });
      push(']');
    } else if (value && typeof value === 'object') {
      push('{');
      Object.entries(value).forEach(([key, item], index) => {
        if (index) push(',');
        push(`${JSON.stringify(key)}:`);
        walk(item, [...pointer, key]);
      });
      push('}');
    } else push(JSON.stringify(value));
  };
  walk(root, []);
  return { text: parts.join(''), spans };
}

/** A field path for an error message. Names that do not look like schema names, or that match a rule, are not echoed. */
export function fieldName(label: string, pointer: Pointer): string {
  const path = pointer
    .map((key, index) =>
      typeof key === 'number'
        ? `[${key}]`
        : /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(key)
          ? `${label || index ? '.' : ''}${key}`
          : '[?]',
    )
    .join('');
  const field = `${label}${path}` || 'request';
  try {
    assertSecretFree(field);
    return field;
  } catch {
    return label || 'request';
  }
}

/**
 * `root` is the parsed JSON about to leave. Each string leaf that `locate` verified as an encoded image is checked in
 * its decoded form instead of as Base64 text; everything else, the keys and the other leaves, is scanned as text.
 * Returns false, having checked nothing, when no leaf was verified: the caller then scans the whole text.
 */
export function scanParsedWithVerifiedImages(
  root: unknown,
  locate: ImageLocator,
  credentials: readonly string[],
  label: string,
): boolean {
  const images = locate(root);
  if (!images.length) return false;
  const { text: masked, spans } = serializeWithMask(
    root,
    new Set(images.map((image) => JSON.stringify(image.pointer))),
  );
  assertPatternFree(masked, (offset) => {
    const span = spans.find((candidate) => candidate.start <= offset && offset < candidate.end);
    return span ? fieldName(label, span.pointer) : label || 'request';
  });
  for (const { pointer, bytes } of images) {
    assertCredentialsAbsent(bytes, credentials);
    assertPatternFree(bytes, fieldName(label, pointer), 'decoded_png');
  }
  return true;
}

/** The same for JSON text: `text` is the exact body about to leave, so what is scanned is derived from those bytes. */
export function scanJsonWithVerifiedImages(
  text: string,
  locate: ImageLocator,
  credentials: readonly string[],
  label: string,
): boolean {
  return scanParsedWithVerifiedImages(JSON.parse(text), locate, credentials, label);
}
