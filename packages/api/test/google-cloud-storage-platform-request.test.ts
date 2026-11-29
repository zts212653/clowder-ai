import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
// The same cap the shared file reader enforces through the secret runtime; no second number.
import { SECRET_PAYLOAD_MAX_BYTES } from '../../../scripts/lib/secret-payload-files.mjs';
import { EventAuditLog } from '../src/domains/cats/services/orchestration/EventAuditLog.js';
import { executePlatformRequest } from '../src/domains/services/openai-platform/request.js';
import {
  googleCloudMediaBucket,
  googleCloudMediaBucketPolicy,
} from '../src/domains/services/openai-platform/request-contract.js';

// One-shot media review (F325, 11-24): a video goes to Cloud Storage once, as raw bytes, and Gemini reads
// it by gs:// address. Inlining it as base64 JSON trips the secret scanner on ~35% of 17MB clips.
const PROJECT = 'household-proj-1';
const BUCKET = `${PROJECT}-cat-cafe-media`;
const OBJECT = `media-${'ab'.repeat(32)}.mp4`;
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const STORAGE = 'https://storage.googleapis.com';
let root: string;
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'google-cloud-storage-'));
  for (const name of ['CAT_CAFE_GLOBAL_CONFIG_ROOT', 'GOOGLE_APPLICATION_CREDENTIALS']) saved[name] = process.env[name];
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  process.env.GOOGLE_APPLICATION_CREDENTIALS = join(root, 'adc.json');
  mkdirSync(join(root, '.cat-cafe'));
  mkdirSync(join(root, 'inputs'));
  writeFileSync(
    join(root, '.cat-cafe/accounts.json'),
    JSON.stringify({
      cloud: { authType: 'oauth', clientId: 'google', googleCloud: { credential: 'local_adc', projectId: PROJECT } },
      studio: { authType: 'api_key', clientId: 'google' },
    }),
  );
  writeFileSync(join(root, '.cat-cafe/credentials.json'), JSON.stringify({ studio: { apiKey: 'FIXTURE_STUDIO_KEY' } }));
  writeFileSync(
    join(root, 'adc.json'),
    JSON.stringify({
      type: 'authorized_user',
      client_id: 'fixture-client.apps.googleusercontent.com',
      client_secret: 'FIXTURE_CLIENT_SECRET',
      refresh_token: 'FIXTURE_REFRESH_TOKEN',
    }),
  );
});
afterEach(() => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

function google(reply: (url: string, init?: RequestInit) => Response = () => Response.json({})) {
  const sent: { url: string; init?: RequestInit }[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url) === TOKEN_URL) return Response.json({ access_token: 'FIXTURE_ACCESS_TOKEN', expires_in: 3599 });
    sent.push({ url: String(url), init });
    return reply(String(url), init);
  }) as typeof globalThis.fetch;
  return {
    sent,
    options: {
      projectRoot: root,
      fileRoot: join(root, 'inputs'),
      outputDir: join(root, 'outputs'),
      auditLog: new EventAuditLog({ auditDir: join(root, 'audit') }),
      fetch,
    },
  };
}

test('the account media bucket is derived from its project', () => {
  assert.equal(googleCloudMediaBucket(PROJECT), BUCKET);
});

test('the media bucket can be created and read, and content-addressed objects looked up and uploaded raw', async () => {
  const bytes = Buffer.concat([Buffer.from([0, 0, 0, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(4096, 7)]);
  writeFileSync(join(root, 'inputs/clip.mp4'), bytes);
  const { sent, options } = google();
  const requests = [
    {
      method: 'POST',
      path: `/storage/v1/b?project=${PROJECT}`,
      contentType: 'application/json',
      body: googleCloudMediaBucketPolicy(PROJECT),
    },
    { method: 'GET', path: `/storage/v1/b/${BUCKET}` },
    { method: 'GET', path: `/storage/v1/b/${BUCKET}/o/${OBJECT}` },
    {
      method: 'POST',
      path: `/upload/storage/v1/b/${BUCKET}/o?uploadType=media&name=${OBJECT}&ifGenerationMatch=0`,
      bodyFile: { path: 'clip.mp4', contentType: 'video/mp4' },
    },
  ];
  for (const request of requests) {
    const receipt = await executePlatformRequest(options, { accountRef: 'cloud', request });
    assert.equal(receipt.status, 'completed', request.path);
    assert.equal(receipt.model, null);
  }
  assert.deepEqual(
    sent.map(({ url }) => url),
    requests.map(({ path }) => `${STORAGE}${path}`),
  );
  for (const { init } of sent) {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer FIXTURE_ACCESS_TOKEN');
    assert.equal(headers.get('x-goog-user-project'), PROJECT);
    assert.equal(init?.redirect, 'error');
  }
  const upload = sent[3].init;
  assert.equal(new Headers(upload?.headers).get('content-type'), 'video/mp4');
  assert.deepEqual(Buffer.from(upload?.body as Uint8Array), bytes);
  assert.equal(JSON.parse(String(sent[0].init?.body)).name, BUCKET);
});

test('Cloud Storage requests off the media bucket or with unsafe options never leave the host', async () => {
  writeFileSync(join(root, 'inputs/clip.mp4'), Buffer.alloc(64, 1));
  writeFileSync(join(root, 'outside.mp4'), Buffer.alloc(64, 1));
  const upload = (query: string, extra: Record<string, unknown> = {}) => ({
    method: 'POST',
    path: `/upload/storage/v1/b/${BUCKET}/o?${query}`,
    bodyFile: { path: 'clip.mp4', contentType: 'video/mp4' },
    ...extra,
  });
  const create = (path: string, name: unknown) => ({
    method: 'POST',
    path,
    contentType: 'application/json',
    body: { name },
  });
  const refused = [
    // another bucket, for every operation
    create('/storage/v1/b?project=household-proj-1', 'someone-elses-bucket'),
    create('/storage/v1/b?project=another-project-9', BUCKET),
    create('/storage/v1/b', BUCKET),
    create(`/storage/v1/b?project=${PROJECT}&predefinedAcl=publicRead`, BUCKET),
    { method: 'GET', path: '/storage/v1/b/someone-elses-bucket' },
    { method: 'GET', path: `/storage/v1/b/someone-elses-bucket/o/${OBJECT}` },
    {
      ...upload(`uploadType=media&name=${OBJECT}`),
      path: `/upload/storage/v1/b/other-bucket/o?uploadType=media&name=${OBJECT}`,
    },
    // nothing else in Cloud Storage: listing, ACLs, IAM, other object names
    { method: 'GET', path: `/storage/v1/b/${BUCKET}/o` },
    { method: 'GET', path: `/storage/v1/b/${BUCKET}/iam` },
    { method: 'GET', path: `/storage/v1/b/${BUCKET}/o/clip.mp4` },
    { method: 'GET', path: `/storage/v1/b/${BUCKET}/o/media%2F${OBJECT}` },
    { method: 'GET', path: `/storage/v1/b/${BUCKET}?projection=full` },
    upload('uploadType=media&name=clip.mp4'),
    upload(`uploadType=media&name=${OBJECT}&predefinedAcl=publicRead`),
    upload(`uploadType=multipart&name=${OBJECT}`),
    upload('uploadType=media'),
    // the raw file body belongs to uploads only, stays inside the file root and is a media type
    upload(`uploadType=media&name=${OBJECT}`, { bodyFile: { path: '../outside.mp4', contentType: 'video/mp4' } }),
    upload(`uploadType=media&name=${OBJECT}`, { bodyFile: { path: 'clip.mp4', contentType: 'text/html' } }),
    upload(`uploadType=media&name=${OBJECT}`, { body: { a: 1 } }),
    {
      method: 'POST',
      path: `/upload/storage/v1/b/${BUCKET}/o?uploadType=media&name=${OBJECT}`,
      contentType: 'application/json',
      body: {},
    },
    {
      method: 'POST',
      path: `/v1/projects/${PROJECT}/locations/global/publishers/google/models/gemini-fixture:generateContent`,
      bodyFile: { path: 'clip.mp4', contentType: 'video/mp4' },
    },
    { method: 'GET', path: `/storage/v1/b/${BUCKET}`, bodyFile: { path: 'clip.mp4', contentType: 'video/mp4' } },
  ];
  const { sent, options } = google();
  for (const request of refused)
    await assert.rejects(executePlatformRequest(options, { accountRef: 'cloud', request }), JSON.stringify(request));
  // An API-key account has no project and never reaches Cloud Storage.
  await assert.rejects(
    executePlatformRequest(options, {
      accountRef: 'studio',
      request: { method: 'GET', path: `/storage/v1/b/${BUCKET}` },
    }),
  );
  assert.deepEqual(sent, []);
});

// Review P1 (codex61-sol, #7452@06ac037): only the bucket name was checked, so ACLs, public access or a
// narrowed lifecycle in the create body reached Google. The body must be the approved policy, exactly.
test('the media bucket is created only with the approved private, 7-day, no-soft-delete policy', async () => {
  const policy = googleCloudMediaBucketPolicy(PROJECT);
  assert.deepEqual(policy.iamConfiguration, {
    uniformBucketLevelAccess: { enabled: true },
    publicAccessPrevention: 'enforced',
  });
  assert.deepEqual(policy.lifecycle, { rule: [{ action: { type: 'Delete' }, condition: { age: 7 } }] });
  assert.deepEqual(policy.softDeletePolicy, { retentionDurationSeconds: '0' });
  const publicRead = [{ entity: 'allUsers', role: 'READER' }];
  const variants = {
    acl: { ...policy, acl: publicRead },
    defaultObjectAcl: { ...policy, defaultObjectAcl: publicRead },
    finegrained: {
      ...policy,
      iamConfiguration: { ...policy.iamConfiguration, uniformBucketLevelAccess: { enabled: false } },
    },
    inherited: { ...policy, iamConfiguration: { ...policy.iamConfiguration, publicAccessPrevention: 'inherited' } },
    prefixedDelete: {
      ...policy,
      lifecycle: {
        rule: [{ action: { type: 'Delete' }, condition: { age: 7, matchesPrefix: ['never-matches-media/'] } }],
      },
    },
    longerDelete: { ...policy, lifecycle: { rule: [{ action: { type: 'Delete' }, condition: { age: 30 } }] } },
    softDelete: { ...policy, softDeletePolicy: { retentionDurationSeconds: '604800' } },
    noSoftDelete: Object.fromEntries(Object.entries(policy).filter(([key]) => key !== 'softDeletePolicy')),
    cors: { ...policy, cors: [{ origin: ['*'], method: ['GET'] }] },
    elsewhere: { ...policy, location: 'EU' },
  };
  const { sent, options } = google();
  for (const [label, body] of Object.entries(variants))
    await assert.rejects(
      executePlatformRequest(options, {
        accountRef: 'cloud',
        request: { method: 'POST', path: `/storage/v1/b?project=${PROJECT}`, contentType: 'application/json', body },
      }),
      /approved/u,
      label,
    );
  assert.deepEqual(sent, []);
});

// Review P1 (codex61-sol, #7452@06ac037): the real per-file cap is the shared reader's, not 120MiB.
test('a raw upload goes up to the shared 64MiB file cap and no further', async () => {
  assert.equal(SECRET_PAYLOAD_MAX_BYTES, 64 * 1024 * 1024);
  writeFileSync(join(root, 'inputs/at-cap.mp4'), Buffer.alloc(SECRET_PAYLOAD_MAX_BYTES, 1));
  writeFileSync(join(root, 'inputs/over-cap.mp4'), Buffer.alloc(SECRET_PAYLOAD_MAX_BYTES + 1, 1));
  const upload = (path: string) => ({
    method: 'POST',
    path: `/upload/storage/v1/b/${BUCKET}/o?uploadType=media&name=${OBJECT}`,
    bodyFile: { path, contentType: 'video/mp4' },
  });
  const { sent, options } = google();
  const fits = await executePlatformRequest(options, { accountRef: 'cloud', request: upload('at-cap.mp4') });
  assert.equal(fits.status, 'completed');
  assert.equal((sent[0].init?.body as Uint8Array).byteLength, SECRET_PAYLOAD_MAX_BYTES);
  await assert.rejects(executePlatformRequest(options, { accountRef: 'cloud', request: upload('over-cap.mp4') }));
  assert.equal(sent.length, 1);
});
