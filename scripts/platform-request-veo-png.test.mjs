import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  completePng,
  idatChunk,
  ihdrChunk,
  keyShapedText,
  pngCarryingText,
  pngChunk,
  pngOf,
  pngWhoseBase64Spells,
  scanlines,
} from '../packages/api/test/helpers/png-fixture.js';

const VEO = '/v1/projects/p1/locations/us-central1/publishers/google/models/veo-fixture:predictLongRunning';
const ACCOUNT_KEY = ['gw', 'key', 'F317_VEO_PNG_FIXTURE_'.repeat(2)].join('-');
const PROXY = /^(?:https?|all|no)_proxy$/iu;

/** A Google gateway account on a local HTTPS receiver, and the real CLI run against a request file. */
async function gateway(run) {
  const root = mkdtempSync(join(tmpdir(), 'platform-cli-veo-'));
  const cert = join(root, 'cert.pem');
  const key = join(root, 'tls-key.pem');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      '/CN=localhost',
    ].concat(['-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost']),
    { stdio: 'ignore' },
  );
  const received = [];
  const server = https.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push({
      path: req.url,
      authenticated: req.headers['x-goog-api-key'] === ACCOUNT_KEY,
      body: Buffer.concat(chunks),
    });
    res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'fixture-veo-png' });
    res.end(JSON.stringify({ name: 'operations/fixture' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    mkdirSync(join(root, '.cat-cafe'));
    writeFileSync(
      join(root, '.cat-cafe/accounts.json'),
      JSON.stringify({
        gw: { clientId: 'google', authType: 'api_key', baseUrl: `https://127.0.0.1:${server.address().port}` },
      }),
    );
    writeFileSync(join(root, '.cat-cafe/credentials.json'), JSON.stringify({ gw: { apiKey: ACCOUNT_KEY } }));
    const send = async (request, name = 'request.json') => {
      const file = join(root, name);
      writeFileSync(file, typeof request === 'string' ? request : JSON.stringify({ accountRef: 'gw', request }));
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('CAT_CAFE_') && !PROXY.test(name)),
      );
      const child = spawn(
        process.execPath,
        [resolve('scripts/platform-request.mjs'), '--request', file, '--output-dir', join(root, 'outputs')],
        {
          cwd: root,
          env: {
            ...env,
            NODE_ENV: 'test',
            LOG_DIR: join(root, 'logs'),
            AUDIT_LOG_DIR: join(root, 'audit'),
            CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
            NODE_EXTRA_CA_CERTS: cert,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (bytes) => {
        stdout += bytes;
      });
      child.stderr.on('data', (bytes) => {
        stderr += bytes;
      });
      const [code] = await once(child, 'close');
      return { code, stdout, stderr, file };
    };
    await run({ root, received, send });
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
}
const veo = (instance, parameters = { sampleCount: 1 }) => ({
  method: 'POST',
  path: VEO,
  contentType: 'application/json',
  body: { instances: [instance], parameters },
});
const image = (bytes) => ({ bytesBase64Encoded: bytes.toString('base64'), mimeType: 'image/png' });

/** Everything a cat could read afterwards: the CLI's output, the request file, and the files the host wrote. */
function visibleText(root, ...streams) {
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (!/^(?:accounts|credentials)\.json$/u.test(entry.name) && !/request\.json$/u.test(entry.name))
        files.push(readFileSync(path, 'utf8'));
    }
  };
  for (const dir of ['outputs', 'logs', 'audit']) if (existsSync(join(root, dir))) walk(join(root, dir));
  return [...streams, ...files].join('\n');
}

test('the real CLI sends a complete Veo PNG whose Base64 spells a key shape, byte for byte, over HTTPS', async () => {
  await gateway(async ({ received, send }) => {
    const request = veo({ prompt: 'a quiet lake at dawn', image: image(pngWhoseBase64Spells()) });
    const result = await send(request);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).status, 'completed');
    assert.equal(received.length, 1);
    assert.equal(received[0].path, VEO);
    assert.equal(received[0].authenticated, true);
    assert.equal(received[0].body.toString('utf8'), JSON.stringify(request.body));
  });
});

test('the real CLI refuses a credential shape in the prompt, metadata or decoded image, and sends nothing', async () => {
  await gateway(async ({ root, received, send }) => {
    const key = keyShapedText();
    const spelled = image(pngWhoseBase64Spells());
    const cases = {
      prompt: [veo({ prompt: `lake ${key}`, image: spelled }), 'request.body.instances[0].prompt', 'request'],
      mimeType: [
        veo({ prompt: 'lake', image: { ...spelled, mimeType: key } }),
        'request.body.instances[0].image.mimeType',
        'request',
      ],
      parameters: [
        veo({ prompt: 'lake', image: spelled }, { negativePrompt: key }),
        'request.body.parameters.negativePrompt',
        'request',
      ],
      decoded: [
        veo({ prompt: 'lake', image: image(pngCarryingText(key)) }),
        'request.body.instances[0].image.bytesBase64Encoded',
        'decoded_png',
      ],
    };
    for (const [name, [request, field, source]] of Object.entries(cases)) {
      const result = await send(request);
      assert.equal(result.code, 1, name);
      assert.equal(result.stdout, '', name);
      assert.deepEqual(
        JSON.parse(result.stderr),
        {
          status: 'not_sent',
          code: 'secret_content_detected',
          ruleId: 'google-api-key',
          field,
          source,
          error: `Request refused before sending (google-api-key at ${field}); no request was sent.`,
        },
        name,
      );
      assert.equal(visibleText(root, result.stdout, result.stderr).includes(key), false, name);
    }
    assert.equal(received.length, 0, 'a refused request must not reach the provider');
  });
});

test('the real CLI keeps refusing what the relaxation does not cover', async () => {
  await gateway(async ({ received, send }) => {
    const spelled = pngWhoseBase64Spells();
    const fake = Buffer.concat([spelled.subarray(0, 8), Buffer.alloc(1), Buffer.from(keyShapedText(), 'base64')]);
    const gemini = '/v1/projects/p1/locations/us-central1/publishers/google/models/gemini-fixture:generateContent';
    const refused = {
      'not a PNG container': veo({ prompt: 'lake', image: image(fake) }),
      'bad checksum': veo({
        prompt: 'lake',
        image: image(Object.assign(Buffer.from(spelled), { 30: spelled[30] ^ 1 })),
      }),
      'another request kind': { ...veo({ prompt: 'lake', image: image(spelled) }), path: gemini },
      'a different field': veo({ prompt: 'lake', lastFrame: image(spelled) }),
    };
    for (const [name, request] of Object.entries(refused)) {
      const result = await send(request);
      assert.equal(result.code, 1, name);
      assert.equal(JSON.parse(result.stderr).code, 'secret_content_detected', name);
      assert.equal(JSON.parse(result.stderr).status, 'not_sent', name);
    }
    assert.equal(received.length, 0);
    // The same body without the key shape is an ordinary request again.
    const plain = await send(veo({ prompt: 'lake', image: image(completePng()) }));
    assert.equal(plain.code, 0, plain.stderr);
    assert.equal(received.length, 1);
  });
});

test('the real CLI gives other refusals a stable code without the request text', async () => {
  await gateway(async ({ root, received, send }) => {
    const key = keyShapedText();
    const malformed = await send(`{"accountRef":"gw","request":{"method":"POST","path":"${VEO}","body":"${key}`);
    assert.equal(malformed.code, 1);
    assert.equal(JSON.parse(malformed.stderr).code, 'secret_content_detected');
    assert.equal(JSON.parse(malformed.stderr).status, 'not_sent');
    // A hit in the raw file has no field to name; its rule and position locate it.
    const located = JSON.parse(malformed.stderr);
    assert.deepEqual([located.ruleId, located.field, located.line], ['google-api-key', 'request file', 1]);
    assert.ok(located.column > 0);
    assert.equal(visibleText(root, malformed.stdout, malformed.stderr).includes(key), false);

    const notJson = await send('not json at all');
    assert.deepEqual(
      [notJson.code, JSON.parse(notJson.stderr).status, JSON.parse(notJson.stderr).code],
      [1, 'not_sent', 'admission_failed'],
    );
    const exact = await send(veo({ prompt: `lake ${ACCOUNT_KEY}` }));
    assert.deepEqual([exact.code, JSON.parse(exact.stderr).code], [1, 'platform_credential_in_request']);
    assert.equal(exact.stderr.includes(ACCOUNT_KEY), false);
    assert.equal(received.length, 0);
  });
});

test('the real CLI refuses a file no decoder would take, and still sends real images of other formats', async () => {
  await gateway(async ({ received, send }) => {
    const end = pngChunk('IEND');
    const broken = {
      'an empty data chunk': (extra) => pngOf(ihdrChunk(), ...extra, pngChunk('IDAT'), end),
      'an indexed image without its palette': (extra) =>
        pngOf(ihdrChunk({ depth: 8, color: 3 }), ...extra, idatChunk(scanlines(2, 2)), end),
      'a critical chunk nobody defined': (extra) =>
        pngOf(ihdrChunk(), ...extra, pngChunk('ABCD', Buffer.from('x')), idatChunk(scanlines(2, 8)), end),
    };
    for (const [name, build] of Object.entries(broken)) {
      const result = await send(veo({ prompt: 'lake', image: image(pngWhoseBase64Spells(keyShapedText(), build)) }));
      assert.equal(result.code, 1, name);
      assert.equal(result.stdout, '', name);
      assert.equal(JSON.parse(result.stderr).status, 'not_sent', name);
      assert.equal(JSON.parse(result.stderr).code, 'secret_content_detected', name);
      assert.equal(result.stderr.includes(keyShapedText()), false, name);
    }
    assert.equal(received.length, 0);
    const indexed = (extra) =>
      pngOf(
        ihdrChunk({ depth: 8, color: 3 }),
        pngChunk('PLTE', Buffer.alloc(6, 1)),
        ...extra,
        idatChunk(scanlines(2, 2)),
        end,
      );
    const request = veo({ prompt: 'lake', image: image(pngWhoseBase64Spells(keyShapedText(), indexed)) });
    const sent = await send(request);
    assert.equal(sent.code, 0, sent.stderr);
    assert.equal(received.length, 1);
    assert.equal(received[0].body.toString('utf8'), JSON.stringify(request.body));
  });
});
