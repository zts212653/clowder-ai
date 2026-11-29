import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { assertSecretFree } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { EventAuditLog } from '../src/domains/cats/services/orchestration/EventAuditLog.js';
import { executePlatformRequest } from '../src/domains/services/openai-platform/request.js';
import {
  completePng,
  greyPng,
  idatChunk,
  ihdrChunk,
  keyShapedText,
  PNG_SIGNATURE,
  pngCarryingText,
  pngChunk,
  pngOf,
  pngWhoseBase64Spells,
  scanlines,
} from './helpers/png-fixture.js';

const KEY = 'FAKE_GOOGLE_PLATFORM_KEY';
const VEO = '/v1/projects/p1/locations/us-central1/publishers/google/models/veo-fixture:predictLongRunning';
let root: string;
let previousRoot: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'google-veo-png-'));
  previousRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
  mkdirSync(join(root, '.cat-cafe'));
  mkdirSync(join(root, 'inputs'));
  writeFileSync(
    join(root, '.cat-cafe/accounts.json'),
    JSON.stringify({
      regional: {
        authType: 'api_key',
        clientId: 'google',
        baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1',
      },
      '11': { authType: 'api_key', clientId: 'openai' },
    }),
  );
  credentials(KEY);
});
afterEach(() => {
  if (previousRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previousRoot;
  rmSync(root, { recursive: true, force: true });
});
function credentials(regionalKey: string) {
  writeFileSync(
    join(root, '.cat-cafe/credentials.json'),
    JSON.stringify({ regional: { apiKey: regionalKey }, '11': { apiKey: 'FAKE_OPENAI_KEY' } }),
  );
}
function harness() {
  const sent: string[] = [];
  const fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    sent.push(String(init?.body));
    return Response.json({});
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
const veoBody = (image: Record<string, unknown>, instance: Record<string, unknown> = {}) => ({
  instances: [{ prompt: 'a quiet lake at dawn', image, ...instance }],
  parameters: { sampleCount: 1 },
});
const png = (bytes: Buffer, mimeType = 'image/png') => ({ bytesBase64Encoded: bytes.toString('base64'), mimeType });
const veo = (body: unknown, path = VEO, accountRef = 'regional') => ({
  accountRef,
  request: { method: 'POST', path, contentType: 'application/json', body },
});

const DETECTED = { code: 'secret_content_detected' };
const EXACT = { code: 'platform_credential_in_request' };
async function assertNotSent(request: ReturnType<typeof veo>, expected: object | RegExp = DETECTED) {
  const { sent, options } = harness();
  await assert.rejects(executePlatformRequest(options, request), expected);
  assert.deepEqual(sent, [], 'a refused request must not reach the provider');
}

test('fixture: a complete PNG whose Base64 spells a key shape is flagged only in its encoded form', () => {
  const bytes = pngWhoseBase64Spells();
  assert.throws(() => assertSecretFree(Buffer.from(bytes.toString('base64'))), /secret_content_detected/);
  assert.doesNotThrow(() => assertSecretFree(bytes));
});

test('a complete Veo PNG reaches the provider byte for byte even when its Base64 spells a key shape', async () => {
  const body = veoBody(png(pngWhoseBase64Spells()));
  const { sent, options } = harness();
  const result = await executePlatformRequest(options, veo(body));
  assert.equal(result.status, 'completed');
  assert.deepEqual(sent, [JSON.stringify(body)]);
});

test('an ordinary Veo request and a resaved PNG without the shape are unchanged', async () => {
  const { sent, options } = harness();
  const plain = veoBody(png(completePng()));
  await executePlatformRequest(options, veo(plain));
  await executePlatformRequest(options, veo({ instances: [{ prompt: 'only text' }] }));
  assert.deepEqual(sent, [JSON.stringify(plain), JSON.stringify({ instances: [{ prompt: 'only text' }] })]);
});

test('credential shapes in the prompt or image metadata stay refused beside a verified PNG', async () => {
  const image = png(pngWhoseBase64Spells());
  await assertNotSent(veo(veoBody(image, { prompt: `quiet lake ${keyShapedText()}` })));
  await assertNotSent(veo(veoBody({ ...image, mimeType: keyShapedText() })));
  await assertNotSent(veo(veoBody(image, { extra: { note: keyShapedText() } })));
  await assertNotSent(veo({ ...veoBody(image), parameters: { negativePrompt: keyShapedText() } }));
});

test('a credential inside the decoded image bytes is refused', async () => {
  await assertNotSent(veo(veoBody(png(pngCarryingText(keyShapedText())))));
});

test('only the Veo image field is relaxed, nowhere else and for no other kind of request', async () => {
  const image = png(pngWhoseBase64Spells());
  await assertNotSent(veo(veoBody({}, { lastFrame: image })));
  await assertNotSent(veo({ instances: [{ prompt: 'x', lastFrame: image }] }));
  await assertNotSent(veo({ instances: [{ prompt: 'x', video: image }] }));
  await assertNotSent(veo(veoBody({ other: image.bytesBase64Encoded })));
  await assertNotSent(veo(veoBody({}, { referenceImages: [{ image }] })));
  await assertNotSent(veo({ instances: [{ prompt: 'x', referenceImages: [{ image }] }] }));
  await assertNotSent(veo({ instances: [{ prompt: 'x' }], image }));
  await assertNotSent(veo({ instances: { image } }));
  const gemini = '/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-fixture:generateContent';
  await assertNotSent(veo(veoBody(image), gemini));
  const predict = '/v1/projects/p1/locations/us-central1/publishers/google/models/veo-fixture:predict';
  await assertNotSent(veo(veoBody(image), predict));
  const imagen = '/v1/projects/p1/locations/us-central1/publishers/google/models/imagen-fixture:predictLongRunning';
  await assertNotSent(veo(veoBody(image), imagen));
  await assertNotSent(veo(veoBody(image), '/v1/projects/p1/locations/us-central1/interactions'));
  await assertNotSent(veo(veoBody(image), '/v1/responses', '11'));
});

test('anything short of a strict Base64 round trip of a complete PNG gets the ordinary scan', async () => {
  const spelled = pngWhoseBase64Spells();
  const good = spelled.toString('base64');
  const flipped = Buffer.from(spelled);
  flipped[flipped.length - 1] ^= 0xff; // IEND checksum
  const header = Buffer.from(spelled);
  header[30] ^= 0xff; // IHDR checksum
  const signatureOnly = Buffer.concat([PNG_SIGNATURE, Buffer.alloc(1), Buffer.from(keyShapedText(), 'base64')]);
  const variants: Record<string, string> = {
    'wrapped lines': `${good.slice(0, 120)}\n${good.slice(120)}`,
    'outside the standard alphabet': `${good.slice(0, 100)}-${good.slice(101)}`,
    'dropped last character': good.slice(0, -1),
    'extra padding': `${good}=`,
    'a signature and nothing else': signatureOnly.toString('base64'),
    'cut inside a chunk': spelled.subarray(0, 80).toString('base64'),
    'no end chunk': spelled.subarray(0, spelled.length - 12).toString('base64'),
    'trailing bytes': Buffer.concat([spelled, Buffer.from('trailer')]).toString('base64'),
    'bad end checksum': flipped.toString('base64'),
    'bad header checksum': header.toString('base64'),
  };
  for (const [name, text] of Object.entries(variants)) {
    const { sent, options } = harness();
    await assert.rejects(
      executePlatformRequest(options, veo(veoBody({ bytesBase64Encoded: text, mimeType: 'image/png' }))),
      DETECTED,
      name,
    );
    assert.deepEqual(sent, [], name);
  }
});

test('a current account credential is matched exactly in the encoded request and in the decoded image', async () => {
  const bytes = pngWhoseBase64Spells();
  const encoded = bytes.toString('base64');
  const inside = /[A-Za-z0-9]{40}/u.exec(encoded.slice(100))?.[0];
  assert.ok(inside, 'the fixture has a plain run to use as the account credential');
  credentials(inside);
  await assertNotSent(veo(veoBody(png(bytes))), EXACT);
  credentials('LIVE_ACCOUNT_CREDENTIAL_FIXTURE');
  await assertNotSent(veo(veoBody(png(pngCarryingText('LIVE_ACCOUNT_CREDENTIAL_FIXTURE')))), EXACT);
  await assertNotSent(veo(veoBody(png(completePng()), { prompt: 'LIVE_ACCOUNT_CREDENTIAL_FIXTURE' })), EXACT);
});

test('a verified PNG does not lift the serialized request limit', async () => {
  const huge = completePng({ extra: [pngChunk('prVt', Buffer.alloc(49 * 1024 * 1024, 0x41))] });
  await assertNotSent(veo(veoBody(png(huge))), /secret_payload_size_limit/);
});

test('a refusal names the rule and the field, and carries no matched text', async () => {
  const key = keyShapedText();
  const { options } = harness();
  const refusal = async (request: ReturnType<typeof veo>) => {
    try {
      await executePlatformRequest(options, request);
    } catch (error) {
      const found = error as Error & { code: string; field: string; source: string; finding: { ruleId: string } };
      for (const text of [found.message, found.stack ?? '', JSON.stringify(found), found.field])
        assert.equal(text.includes(key), false);
      return found;
    }
    throw new Error('expected a refusal');
  };
  const image = png(pngWhoseBase64Spells());
  const prompt = await refusal(veo(veoBody(image, { prompt: `quiet lake ${key}` })));
  assert.deepEqual(
    [prompt.code, prompt.finding.ruleId, prompt.field, prompt.source],
    ['secret_content_detected', 'google-api-key', 'request.body.instances[0].prompt', 'request'],
  );
  const decoded = await refusal(veo(veoBody(png(pngCarryingText(key)))));
  assert.deepEqual(
    [decoded.code, decoded.finding.ruleId, decoded.field, decoded.source],
    ['secret_content_detected', 'google-api-key', 'request.body.instances[0].image.bytesBase64Encoded', 'decoded_png'],
  );
  // Non-ASCII text before the match must not shift the reported field: offsets are bytes, not characters.
  const shifted = await refusal(
    veo({ ...veoBody(image, { prompt: '静かな湖の夜明け' }), parameters: { negativePrompt: key } }),
  );
  assert.equal(shifted.field, 'request.body.parameters.negativePrompt');
  // A key name shaped like a credential is never echoed into the field.
  const named = await refusal(veo({ ...veoBody(image), parameters: { [key]: key } }));
  assert.equal(named.field.includes(key), false);
});

const END = pngChunk('IEND');
const plte = (entries: number) => pngChunk('PLTE', Buffer.alloc(entries * 3, 1));

test('a file no decoder would take never gets the exemption, however well its chunks add up', async () => {
  const broken: Record<string, (extra: Buffer[]) => Buffer> = {
    'an empty data chunk': (extra) => pngOf(ihdrChunk(), ...extra, pngChunk('IDAT'), END),
    'a compressed stream that ends early': (extra) => pngOf(ihdrChunk(), ...extra, idatChunk(scanlines(1, 8)), END),
    'a filter type of 9': (extra) => pngOf(ihdrChunk(), ...extra, idatChunk(scanlines(2, 8, 9)), END),
    'an indexed image without its palette': (extra) =>
      pngOf(ihdrChunk({ depth: 8, color: 3 }), ...extra, idatChunk(scanlines(2, 2)), END),
    'a palette after the image data': (extra) =>
      pngOf(ihdrChunk({ depth: 8, color: 3 }), ...extra, idatChunk(scanlines(2, 2)), plte(2), END),
    'a critical chunk nobody defined': (extra) =>
      pngOf(ihdrChunk(), ...extra, pngChunk('ABCD', Buffer.from('x')), idatChunk(scanlines(2, 8)), END),
  };
  for (const [name, build] of Object.entries(broken)) {
    const spelled = pngWhoseBase64Spells(keyShapedText(), build);
    assert.throws(() => assertSecretFree(Buffer.from(spelled.toString('base64'))), /secret_content_detected/, name);
    await assertNotSent(veo(veoBody(png(spelled))));
  }
});

test('real image formats beyond plain RGBA qualify too', async () => {
  const real: Record<string, (extra: Buffer[]) => Buffer> = {
    'indexed with its palette': (extra) =>
      pngOf(ihdrChunk({ depth: 8, color: 3 }), plte(2), ...extra, idatChunk(scanlines(2, 2)), END),
    interlaced: (extra) =>
      pngOf(
        ihdrChunk({ depth: 8, color: 0, interlace: 1 }),
        ...extra,
        idatChunk(Buffer.from([0, 1, 0, 2, 0, 3, 4])),
        END,
      ),
    '16-bit RGB': (extra) => pngOf(ihdrChunk({ depth: 16, color: 2 }), ...extra, idatChunk(scanlines(2, 12)), END),
  };
  for (const [name, build] of Object.entries(real)) {
    const spelled = pngWhoseBase64Spells(keyShapedText(), build);
    const { sent, options } = harness();
    const body = veoBody(png(spelled));
    await executePlatformRequest(options, veo(body));
    assert.deepEqual(sent, [JSON.stringify(body)], name);
  }
});

test('an image that would overspend the request decode budget is scanned as text, not waved through', async () => {
  // 1-bit greyscale, 48 MiB decoded and about 50 KiB on the wire: three of them are 144 MiB, over the 128 MiB budget.
  const shape = { width: 2 ** 19, height: 768 };
  const plain = greyPng(shape);
  const spelled = pngWhoseBase64Spells(keyShapedText(), (extra) => greyPng({ ...shape, extra }));
  const bodyOf = (...images: Buffer[]) => ({
    instances: images.map((bytes) => ({ prompt: 'a quiet lake', image: png(bytes) })),
    parameters: { sampleCount: 1 },
  });
  // The image that fits is exempt, and the one that does not is checked as text and has nothing to find.
  const first = bodyOf(spelled, plain, plain);
  const { sent, options } = harness();
  await executePlatformRequest(options, veo(first));
  assert.deepEqual(sent, [JSON.stringify(first)]);
  // The same bytes past the budget get the ordinary scan and are refused, naming the image.
  const refusal = await executePlatformRequest(harness().options, veo(bodyOf(plain, plain, spelled))).then(
    () => undefined,
    (error: Error & { field?: string }) => error,
  );
  assert.deepEqual(
    [(refusal as { code?: string } | undefined)?.code, (refusal as { field?: string } | undefined)?.field],
    ['secret_content_detected', 'request.body.instances[2].image.bytesBase64Encoded'],
  );
});
