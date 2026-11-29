import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { createPlatformInputReader } from '../src/domains/services/openai-platform/input-files.js';
import { completePng, keyShapedText, pngCarryingText, pngWhoseBase64Spells } from './helpers/png-fixture.js';

const VEO = '/v1/projects/p1/locations/us-central1/publishers/google/models/veo-fixture:predictLongRunning';
let root: string;
let inputs: string;
let previous: string | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'platform-request-file-'));
  inputs = join(root, 'inputs');
  mkdirSync(join(root, '.cat-cafe'), { recursive: true });
  mkdirSync(inputs);
  writeFileSync(join(root, '.cat-cafe/accounts.json'), '{}');
  previous = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previous;
  rmSync(root, { recursive: true, force: true });
});
const reader = (credentials: string[] = []) =>
  createPlatformInputReader({ projectRoot: root, fileRoot: inputs, credentials });
const veo = (image: object, prompt = 'a quiet lake') => ({
  accountRef: 'a',
  request: { method: 'POST', path: VEO, body: { instances: [{ prompt, image }] } },
});
const asImage = (bytes: Buffer) => ({ bytesBase64Encoded: bytes.toString('base64'), mimeType: 'image/png' });

test('a request file is read once; changing it afterwards cannot change what is sent', () => {
  const file = join(inputs, 'request.json');
  const first = veo(asImage(pngWhoseBase64Spells()));
  writeFileSync(file, JSON.stringify(first, null, 2));
  const frozen = reader().readRequest(file);
  writeFileSync(file, JSON.stringify(veo(asImage(completePng()), `lake ${keyShapedText()}`)));
  assert.deepEqual(frozen, first);
});

test('a request file outside the selected root, through a link, or a credential store is refused before it is read', () => {
  const outside = join(root, 'outside.json');
  writeFileSync(outside, JSON.stringify(veo(asImage(completePng()))));
  assert.throws(() => reader().readRequest(outside), /escapes the selected file root/);
  assert.throws(() => reader().readRequest('../outside.json'), /escapes the selected file root/);
  symlinkSync(outside, join(inputs, 'link.json'));
  assert.throws(() => reader().readRequest(join(inputs, 'link.json')), /escapes the selected file root/);
  mkdirSync(join(inputs, '.cat-cafe'));
  writeFileSync(join(inputs, '.cat-cafe/credentials.json'), '{}');
  assert.throws(() => reader().readRequest(join(inputs, '.cat-cafe/credentials.json')), /cannot be a credential store/);
});

test('the account store credential file is refused even when the selected root contains it', () => {
  const store = join(root, '.cat-cafe', 'credentials.json');
  writeFileSync(store, '{"a":{"apiKey":"x"}}');
  const wide = createPlatformInputReader({ projectRoot: root, fileRoot: root, credentials: [] });
  assert.throws(() => wide.readRequest(store), /cannot be a credential store/);
});

test('a directory, an oversized file and a file over the running total are refused', () => {
  mkdirSync(join(inputs, 'folder'));
  assert.throws(() => reader().readRequest(join(inputs, 'folder')), { message: 'secret_payload_uninspectable' });
  const big = join(inputs, 'big.json');
  writeFileSync(big, '');
  truncateSync(big, 64 * 1024 * 1024 + 1);
  assert.throws(() => reader().readRequest(big), { message: 'secret_payload_size_limit' });
  const half = join(inputs, 'half.json');
  writeFileSync(half, '');
  truncateSync(half, 60 * 1024 * 1024);
  const shared = reader();
  assert.throws(() => shared.readRequest(half), SyntaxError);
  assert.throws(() => shared.readRequest(half), SyntaxError);
  assert.throws(() => shared.readRequest(half), /exceeds input limit/);
});

test('a request file with a credential shape is refused by what it is, even when it is not valid JSON', () => {
  const key = keyShapedText();
  const invalid = join(inputs, 'invalid.json');
  writeFileSync(invalid, `{"prompt": "${key}`);
  assert.throws(() => reader().readRequest(invalid), { code: 'secret_content_detected', field: 'request file' });
  const plain = join(inputs, 'plain.json');
  writeFileSync(plain, 'not json');
  assert.throws(() => reader().readRequest(plain), SyntaxError);
});

test('a shape in an ordinary request file is located by line and column, never by value', () => {
  const key = keyShapedText();
  const file = join(inputs, 'ordinary.json');
  writeFileSync(
    file,
    `${JSON.stringify({ accountRef: 'a', request: { method: 'POST', path: '/v1/responses', body: { input: key } } }, null, 2)}\n`,
  );
  try {
    reader().readRequest(file);
    assert.fail('expected a refusal');
  } catch (error) {
    const found = error as Error & {
      code: string;
      field: string;
      finding: { ruleId: string; line: number; column: number };
    };
    assert.equal(found.code, 'secret_content_detected');
    assert.equal(found.field, 'request file');
    assert.equal(found.finding.ruleId, 'google-api-key');
    assert.equal(found.finding.line, 7);
    assert.equal(JSON.stringify(found).includes(key), false);
  }
});

test('a request file with a verified Veo PNG is judged by its decoded bytes, anything else in it as text', () => {
  const key = keyShapedText();
  const accepted = join(inputs, 'accepted.json');
  const body = veo(asImage(pngWhoseBase64Spells()));
  writeFileSync(accepted, `${JSON.stringify(body, null, 2)}\n`);
  assert.deepEqual(reader().readRequest(accepted), body);
  for (const [name, request, field, source] of [
    ['prompt', veo(asImage(pngWhoseBase64Spells()), `lake ${key}`), 'request.body.instances[0].prompt', 'request'],
    [
      'decoded',
      veo(asImage(pngCarryingText(key))),
      'request.body.instances[0].image.bytesBase64Encoded',
      'decoded_png',
    ],
  ] as const) {
    const file = join(inputs, `${name}.json`);
    writeFileSync(file, JSON.stringify(request));
    assert.throws(() => reader().readRequest(file), { code: 'secret_content_detected', field, source }, name);
  }
});

test('an exact current credential is refused in the request file text and in the decoded image', () => {
  const file = join(inputs, 'exact.json');
  writeFileSync(file, JSON.stringify(veo(asImage(pngCarryingText('CURRENT_ACCOUNT_CREDENTIAL')))));
  assert.throws(() => reader(['CURRENT_ACCOUNT_CREDENTIAL']).readRequest(file), {
    code: 'platform_credential_in_request',
  });
  writeFileSync(file, JSON.stringify(veo(asImage(completePng()), 'x CURRENT_ACCOUNT_CREDENTIAL')));
  assert.throws(() => reader(['CURRENT_ACCOUNT_CREDENTIAL']).readRequest(file), {
    code: 'platform_credential_in_request',
  });
});
