import { promisify } from 'node:util';
import { brotliCompress, deflate, gzip, constants as zlibConstants } from 'node:zlib';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

const gzipAsync = promisify(gzip);
const deflateAsync = promisify(deflate);
const brotliCompressAsync = promisify(brotliCompress);

export const HTTP_COMPRESSION_THRESHOLD_BYTES = 1024;

type SupportedEncoding = 'br' | 'gzip' | 'deflate';

const ENCODING_PREFERENCE: Record<SupportedEncoding, number> = {
  br: 3,
  gzip: 2,
  deflate: 1,
};

function parseQuality(rawParams: string[]): number {
  for (const param of rawParams) {
    const [key, value] = param.split('=').map((part) => part.trim().toLowerCase());
    if (key !== 'q' || value === undefined) continue;
    const parsed = Number.parseFloat(value);
    if (!Number.isFinite(parsed) || parsed < 0) return 0;
    return Math.min(1, parsed);
  }
  return 1;
}

function normalizeEncodingToken(token: string): SupportedEncoding | '*' | null {
  if (token === '*') return '*';
  if (token === 'br' || token === 'gzip' || token === 'deflate') return token;
  if (token === 'x-gzip') return 'gzip';
  return null;
}

function parseAcceptEncodingHeader(headerValue: string): {
  explicitQuality: Map<SupportedEncoding, number>;
  wildcardQuality: number | null;
} {
  const explicitQuality = new Map<SupportedEncoding, number>();
  let wildcardQuality: number | null = null;
  for (const rawEntry of headerValue.split(',')) {
    const parts = rawEntry
      .split(';')
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) continue;
    const token = normalizeEncodingToken(parts[0].toLowerCase());
    if (!token) continue;
    const quality = parseQuality(parts.slice(1));
    if (token === '*') wildcardQuality = quality;
    else explicitQuality.set(token, quality);
  }
  return { explicitQuality, wildcardQuality };
}

export function selectResponseEncoding(acceptEncodingHeader: string | string[] | undefined): SupportedEncoding | null {
  if (!acceptEncodingHeader) return null;
  const headerValue = Array.isArray(acceptEncodingHeader) ? acceptEncodingHeader.join(',') : acceptEncodingHeader;
  const { explicitQuality, wildcardQuality } = parseAcceptEncodingHeader(headerValue);

  let best: SupportedEncoding | null = null;
  let bestQuality = 0;
  for (const candidate of ['br', 'gzip', 'deflate'] as const) {
    const quality = explicitQuality.get(candidate) ?? wildcardQuality ?? 0;
    if (quality <= 0) continue;
    const winsTie =
      quality === bestQuality && (best === null || ENCODING_PREFERENCE[candidate] > ENCODING_PREFERENCE[best]);
    if (quality > bestQuality || winsTie) {
      best = candidate;
      bestQuality = quality;
    }
  }
  return best;
}

function isCompressibleContentType(rawContentType: unknown): boolean {
  if (typeof rawContentType !== 'string') return false;
  const mime = rawContentType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (!mime || mime === 'text/event-stream') return false;
  if (mime.startsWith('text/')) return true;
  if (
    mime === 'application/json' ||
    mime === 'application/javascript' ||
    mime === 'application/xml' ||
    mime === 'image/svg+xml'
  ) {
    return true;
  }
  return mime.endsWith('+json') || mime.endsWith('+xml');
}

function appendVaryAcceptEncoding(reply: FastifyReply): void {
  const existing = reply.getHeader('vary');
  const existingValues = Array.isArray(existing)
    ? existing.flatMap((v) => String(v).split(','))
    : typeof existing === 'string'
      ? existing.split(',')
      : [];
  const normalized = existingValues.map((v) => v.trim()).filter(Boolean);
  if (normalized.some((v) => v === '*' || v.toLowerCase() === 'accept-encoding')) return;
  normalized.push('Accept-Encoding');
  reply.header('vary', normalized.join(', '));
}

function hasNoTransformCacheControl(reply: FastifyReply): boolean {
  const cacheControl = reply.getHeader('cache-control');
  if (!cacheControl) return false;
  const value = Array.isArray(cacheControl) ? cacheControl.join(',') : String(cacheControl);
  return /(?:^|,)\s*no-transform\b/i.test(value);
}

function toPayloadBuffer(payload: unknown): Buffer | null {
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  return null;
}

function shouldSkipCompression(request: FastifyRequest, reply: FastifyReply, payload: unknown): boolean {
  if (request.method === 'HEAD') return true;
  // Watcher tool callbacks persist the uncompressed JSON body inside a later onSend hook
  // (callback-auth-prehandler.ts requires `typeof payload === 'string'`); compressing first
  // would turn payload into a Buffer and silently starve completeWatcherToolCallback.
  if (request.watcherToolTicket) return true;
  const statusCode = reply.statusCode;
  if (statusCode < 200 || statusCode === 204 || statusCode === 206 || statusCode === 304) return true;
  if (reply.getHeader('content-encoding') !== undefined || hasNoTransformCacheControl(reply)) return true;
  if (payload === null || payload === undefined || typeof (payload as { pipe?: unknown }).pipe === 'function') {
    return true;
  }
  return !isCompressibleContentType(reply.getHeader('content-type'));
}

async function compressBuffer(buffer: Buffer, encoding: SupportedEncoding): Promise<Buffer> {
  if (encoding === 'br') {
    return brotliCompressAsync(buffer, {
      params: {
        [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
        [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
      },
    });
  }
  if (encoding === 'gzip') return gzipAsync(buffer, { level: 6 });
  return deflateAsync(buffer, { level: 6 });
}

export function installHttpCompression(app: FastifyInstance, options: { threshold?: number } = {}): void {
  const threshold = options.threshold ?? HTTP_COMPRESSION_THRESHOLD_BYTES;

  app.addHook('onSend', async (request: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (shouldSkipCompression(request, reply, payload)) return payload;

    const rawBuffer = toPayloadBuffer(payload);
    if (!rawBuffer || rawBuffer.byteLength < threshold) return payload;

    appendVaryAcceptEncoding(reply);
    const encoding = selectResponseEncoding(request.headers['accept-encoding']);
    if (!encoding) return payload;

    const compressed = await compressBuffer(rawBuffer, encoding);
    if (compressed.byteLength >= rawBuffer.byteLength) return payload;

    reply.header('content-encoding', encoding);
    reply.removeHeader('content-length');
    return compressed;
  });
}
