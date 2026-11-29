import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const apiRoot = fileURLToPath(new URL('..', import.meta.url));
const child = fileURLToPath(new URL('./helpers/veo-png-many-chunks-child.ts', import.meta.url));

/** A fresh process with a 256 MB heap: a limit a host may well run under, and one the old text scan fits in. */
function packChunks(count: number, mode: 'plain' | 'spelled') {
  const result = spawnSync(
    process.execPath,
    ['--max-old-space-size=256', '--import', 'tsx', child, String(count), mode],
    { cwd: apiRoot, encoding: 'utf8', timeout: 180_000 },
  );
  assert.equal(result.signal, null, `the process must not be killed: ${result.stderr.slice(0, 300)}`);
  assert.equal(result.status, 0, result.stderr.slice(0, 600));
  return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as {
    outcome: string;
    code?: string;
    pngMiB: number;
  };
}

test('millions of empty chunks inside a PNG cannot exhaust the heap: past the chunk limit the old text scan applies', () => {
  // About 23 MiB of image and 30 MiB of body, both far inside the request limits.
  const plain = packChunks(2_000_000, 'plain');
  assert.deepEqual([plain.outcome, plain.pngMiB >= 20], ['accepted', true]);
  // The Base64 spells a key shape: not verified, so not exempt, so refused as before rather than waved through.
  const spelled = packChunks(2_000_000, 'spelled');
  assert.deepEqual([spelled.outcome, spelled.code], ['refused', 'secret_content_detected']);
});
