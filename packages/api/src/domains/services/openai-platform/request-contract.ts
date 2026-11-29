import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const file = z.object({ path: z.string().min(1), filename: z.string().optional(), contentType: z.string().optional() });
const field = z.union([z.string(), z.number().finite(), z.boolean(), z.object({ fromFile: z.string().min(1) })]);
export const platformRequestSchema = z.object({
  accountRef: z.string().min(1).max(160),
  request: z.object({
    method: z.enum(['GET', 'POST', 'DELETE']),
    path: z.string().min(1).max(8192),
    headers: z.record(z.string()).optional(),
    contentType: z.string().optional(),
    body: z.unknown().optional(),
    fields: z.record(z.union([field, z.array(field)])).optional(),
    files: z.record(z.union([file, z.array(file)])).optional(),
    // Raw media bytes from one input file, for a Cloud Storage upload: scanned as bytes, never as base64 text.
    bodyFile: z
      .object({
        path: z.string().min(1),
        contentType: z.string().regex(/^(?:(?:video|audio|image)\/[a-z0-9][a-z0-9.+-]{0,100}|application\/pdf)$/u),
      })
      .optional(),
  }),
  timeoutMs: z.number().int().min(1000).max(900_000).default(300_000),
  maxResponseBytes: z
    .number()
    .int()
    .min(1)
    .max(512 * 1024 * 1024)
    .default(128 * 1024 * 1024),
});
export type PlatformRequest = z.infer<typeof platformRequestSchema>;
export function parsePlatformRequest(value: unknown): PlatformRequest {
  const parsed = platformRequestSchema.safeParse(value);
  if (!parsed.success) throw new Error('Invalid platform request envelope');
  const input = parsed.data;
  const { body, fields, files, bodyFile } = input.request;
  if (input.request.method !== 'POST' && (body !== undefined || fields || files || bodyFile))
    throw new Error('GET and DELETE platform requests must not contain a body');
  if (bodyFile && (body !== undefined || fields || files || input.request.contentType))
    throw new Error('A file body is the whole request body');
  return input;
}
export interface PlatformRequestReceipt {
  callId: string;
  accountRef: string;
  provider: PlatformProvider;
  method: string;
  path: string;
  model: string | null;
  status: 'completed' | 'http_error' | 'unconfirmed';
  startedAt: string;
  durationMs: number;
  timeoutMs: number;
  httpStatus: number | null;
  requestId: string | null;
  contentType: string | null;
  responseHeaders: Record<string, string> | null;
  responseFile: string | null;
  responseBytes: number;
  responseSha256: string | null;
  receiptFile: string;
  usage: unknown;
  cost: null;
  error: string | null;
}

export type PlatformProvider = 'openai' | 'google';
type Method = PlatformRequest['request']['method'];

const OPENAI_PATHS: Record<Method, RegExp> = {
  POST: /^\/v1\/(?:responses|chat\/completions|completions|decisions|embeddings|moderations|images\/(?:generations|edits|variations)|audio\/(?:speech|transcriptions|translations)|files|uploads|uploads\/[^/]+\/(?:parts|complete|cancel)|videos|videos\/[^/]+\/remix)$/u,
  GET: /^\/v1\/(?:models(?:\/[^/]+)?|responses\/[^/]+|chat\/completions\/[^/]+|files(?:\/[^/]+(?:\/content)?)?|videos(?:\/[^/]+(?:\/content)?)?)$/u,
  DELETE: /^\/v1\/files\/[^/]+$/u,
};
// Vertex AI publisher models, with or without a project/location prefix, their long-running operations and
// Lyria interactions. No endpoints, tuning, datasets, caches, batch jobs or IAM.
const VERTEX = String.raw`\/v1(?:beta1)?\/`;
const SCOPE = String.raw`projects\/[^/:]+\/locations\/[^/:]+\/`;
const MODEL = String.raw`publishers\/google\/models\/[^/:]+`;
const GOOGLE_PATHS: Record<Method, RegExp> = {
  POST: new RegExp(
    `^${VERTEX}(?:(?:${SCOPE})?${MODEL}:(?:generateContent|streamGenerateContent|countTokens|computeTokens|predict|predictLongRunning|fetchPredictOperation)|${SCOPE}interactions)$`,
    'u',
  ),
  GET: new RegExp(
    `^${VERTEX}(?:(?:${SCOPE})?publishers/google/models(?:/[^/:]+)?|${SCOPE}(?:${MODEL}/)?operations/[^/:]+|${SCOPE}interactions/[^/:]+)$`,
    'u',
  ),
  DELETE: /(?!)/u,
};
// Cloud Storage, for the one-shot media review only: the account's own media bucket (create, read) and its
// content-addressed objects (look up, upload raw). No listing, ACLs, IAM, deletion or any other bucket.
const BUCKET = '[a-z0-9][a-z0-9-]{1,61}[a-z0-9]';
const MEDIA_OBJECT = /^media-[0-9a-f]{64}\.[a-z0-9]{1,8}$/u;
const STORAGE_PATHS: Record<Method, RegExp> = {
  POST: new RegExp(`^/(?:storage/v1/b|upload/storage/v1/b/${BUCKET}/o)$`, 'u'),
  GET: new RegExp(`^/storage/v1/b/${BUCKET}(?:/o/media-[0-9a-f]{64}\\.[a-z0-9]{1,8})?$`, 'u'),
  DELETE: /(?!)/u,
};
const isStoragePath = (path: string) => /^\/(?:upload\/)?storage\//u.test(path);

/** API families, not model/parameter whitelists. No key, organization, billing or training administration. */
export function assertInferencePath(provider: PlatformProvider, method: Method, path: string): void {
  if (!path.startsWith('/') || path.startsWith('//') || /[\\#\r\n\0]/u.test(path))
    throw new Error('Unsupported platform API path');
  const pathname = path.split('?', 1)[0];
  const decoded = decodeURIComponent(pathname);
  if (decoded !== pathname || decoded.split('/').some((x) => x === '.' || x === '..'))
    throw new Error('Platform API path must be canonical');
  // Google also accepts ?key=; the host alone authenticates, in a header.
  if (provider === 'google' && new URLSearchParams(path.slice(pathname.length + 1)).has('key'))
    throw new Error('Platform authentication belongs to the host');
  const allowed =
    provider === 'google'
      ? GOOGLE_PATHS[method].test(pathname) || STORAGE_PATHS[method].test(pathname)
      : OPENAI_PATHS[method].test(pathname);
  if (!allowed) throw new Error('Platform API path is outside inference and file access');
}

/** The one Cloud Storage bucket a Google Cloud login may use, named after its project. */
export function googleCloudMediaBucket(projectId: string): string {
  return `${projectId}-cat-cafe-media`;
}

/** Every query parameter is one of `names`, none repeated: no ACL, projection or other options slip in. */
function queryOnly(url: URL, ...names: string[]): boolean {
  const keys = [...url.searchParams.keys()];
  return keys.every((key) => names.includes(key)) && new Set(keys).size === keys.length;
}

/**
 * The one bucket configuration You approved (11-24): private (uniform access, public access prevention
 * enforced), every object deleted 7 days after it was written, no soft-delete copy billing 7 more days.
 */
export function googleCloudMediaBucketPolicy(projectId: string) {
  return {
    name: googleCloudMediaBucket(projectId),
    location: 'US-CENTRAL1',
    storageClass: 'STANDARD',
    iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: 'enforced' },
    lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: 7 } }] },
    softDeletePolicy: { retentionDurationSeconds: '0' },
    labels: { purpose: 'cat-cafe-one-shot-media-review' },
  };
}

function assertBucketCreate(url: URL, request: PlatformRequest['request'], projectId: string): void {
  if (!queryOnly(url, 'project') || url.searchParams.get('project') !== projectId)
    throw new Error('Cloud Storage can only create the account media bucket');
  // Any other field (ACLs, CORS, a narrower lifecycle, another location) is outside the approval.
  if (!isDeepStrictEqual(request.body, googleCloudMediaBucketPolicy(projectId)))
    throw new Error('Cloud Storage creates the media bucket only with the approved private 7-day policy');
}

function assertMediaUpload(url: URL, request: PlatformRequest['request']): void {
  if (!queryOnly(url, 'uploadType', 'name', 'ifGenerationMatch') || url.searchParams.get('uploadType') !== 'media')
    throw new Error('Cloud Storage uploads are simple media uploads without ACL options');
  if (!MEDIA_OBJECT.test(url.searchParams.get('name') ?? '') || !request.bodyFile)
    throw new Error('Cloud Storage uploads a media file body');
}

function assertStorageRequest(request: PlatformRequest['request'], projectId: string): void {
  const url = new URL(request.path, 'https://storage.googleapis.com');
  if (url.pathname === '/storage/v1/b') {
    assertBucketCreate(url, request, projectId);
    return;
  }
  const uploading = url.pathname.startsWith('/upload/');
  // /storage/v1/b/{bucket}[/o/{object}] or /upload/storage/v1/b/{bucket}/o
  const segments = url.pathname.split('/');
  const bucket = uploading ? segments[5] : segments[4];
  if (bucket !== googleCloudMediaBucket(projectId))
    throw new Error('Cloud Storage requests must name the account media bucket');
  if (uploading) {
    assertMediaUpload(url, request);
    return;
  }
  const object = segments[6];
  if (!queryOnly(url) || (object !== undefined && !MEDIA_OBJECT.test(object)))
    throw new Error('Cloud Storage reads are limited to the bucket and its media objects');
}

/**
 * A Google Cloud login spends one project. Vertex: the path names it and its location picks the host.
 * Cloud Storage: only the project's media bucket. A raw file body exists for media uploads alone.
 */
export function googleCloudOrigin(request: PlatformRequest['request'], projectId: string): string {
  if (isStoragePath(request.path)) {
    assertStorageRequest(request, projectId);
    return 'https://storage.googleapis.com';
  }
  if (request.bodyFile) throw new Error('A file body is only for Cloud Storage media uploads');
  return googleCloudVertexOrigin(request.method, request.path, projectId);
}

/** API-key accounts have no project, so no Cloud Storage bucket. */
export function assertNotStoragePath(path: string): void {
  if (isStoragePath(path)) throw new Error('Cloud Storage needs a Google Cloud login');
}

/** Vertex names the model in the path; OpenAI bodies carry their own. */
export function platformPathModel(provider: PlatformProvider, path: string): string | null {
  return provider === 'google' ? (/\/publishers\/google\/models\/([^/:?]+)/u.exec(path)?.[1] ?? null) : null;
}

/**
 * A Google Cloud login spends one project: the path must name it, and its location picks the Vertex host.
 * Reading the publisher model catalog spends nothing and has no project in its path.
 */
export function googleCloudVertexOrigin(method: Method, path: string, projectId: string): string {
  if (method === 'GET' && /^\/v1(?:beta1)?\/publishers\/google\/models(?:\?|$)/u.test(path))
    return 'https://aiplatform.googleapis.com';
  const scope = /^\/v1(?:beta1)?\/projects\/([^/:]+)\/locations\/([a-z0-9-]+)\//u.exec(path);
  if (!scope || scope[1] !== projectId) throw new Error('Google Cloud requests must name the account project');
  return scope[2] === 'global' ? 'https://aiplatform.googleapis.com' : `https://${scope[2]}-aiplatform.googleapis.com`;
}
