import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { readBoundedPayload, readSecretPayload, SECRET_PAYLOAD_MAX_BYTES } from './secret-payload-files.mjs';

const root = mkdtempSync(join(tmpdir(), 'secret-payload-files-'));
after(() => rmSync(root, { recursive: true, force: true }));
// Assembled at run time so this source holds no credential-shaped literal.
const shaped = ['AI', 'za', 'Xk3Pq9Lm2Nv7Rt4Sw8Yb1Cd6Ef0Gh5Jz2Ak'].join('');

test('the bounded read returns the file as it is and leaves inspection to its caller', () => {
  writeFileSync(join(root, 'body.txt'), `lake ${shaped}`);
  assert.equal(readBoundedPayload('body.txt', root, { files: [], directories: [] }).toString(), `lake ${shaped}`);
  // The same bytes through the scanning reader are still refused.
  assert.throws(() => readSecretPayload('body.txt', root, { files: [], directories: [] }), /secret_content_detected/);
});

test('the scanning reader returns what the bounded read returned when nothing matches', () => {
  writeFileSync(join(root, 'plain.txt'), 'a quiet lake');
  const sources = { files: [], directories: [] };
  assert.deepEqual(readSecretPayload('plain.txt', root, sources), readBoundedPayload('plain.txt', root, sources));
});

test('a credential source is refused before it is opened, a non-file and an oversized file before they are read', () => {
  const source = join(root, 'credentials.json');
  // The file does not exist: a refusal by name proves the source check came first.
  assert.throws(() => readBoundedPayload(source, root, { files: [source], directories: [] }), {
    message: 'credential_source_blocked_before_read',
  });
  mkdirSync(join(root, 'folder'));
  assert.throws(() => readBoundedPayload('folder', root, { files: [], directories: [] }), {
    message: 'secret_payload_uninspectable',
  });
  writeFileSync(join(root, 'huge.bin'), '');
  truncateSync(join(root, 'huge.bin'), SECRET_PAYLOAD_MAX_BYTES + 1);
  assert.throws(() => readBoundedPayload('huge.bin', root, { files: [], directories: [] }), {
    message: 'secret_payload_size_limit',
  });
});
