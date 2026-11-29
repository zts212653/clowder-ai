// Child process for veo-png-resource-bounds.test.ts, run with a small heap. Packs `count` empty private chunks into a
// PNG, sends it through the real body admission and prints the outcome on the last line. It must never die by OOM.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPlatformInputReader } from '../../src/domains/services/openai-platform/input-files.js';
import { veoImageLocator } from '../../src/domains/services/openai-platform/veo-image-role.js';
import { completePng, keyShapedText, pngChunk, pngWhoseBase64Spells } from './png-fixture.js';

const count = Number(process.argv[2]);
const spelled = process.argv[3] === 'spelled';
const one = pngChunk('prVt');
const many = Buffer.alloc(one.length * count);
many.fill(one);
const png = spelled
  ? pngWhoseBase64Spells(keyShapedText(), (extra) => completePng({ extra: [...extra, many] }))
  : completePng({ extra: [many] });
const body = JSON.stringify({
  instances: [{ prompt: 'x', image: { bytesBase64Encoded: png.toString('base64'), mimeType: 'image/png' } }],
});
const root = mkdtempSync(join(tmpdir(), 'veo-png-many-chunks-'));
mkdirSync(join(root, '.cat-cafe'));
writeFileSync(join(root, '.cat-cafe/accounts.json'), '{}');
process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
const reader = createPlatformInputReader({ projectRoot: root, fileRoot: root, credentials: [], provider: 'google' });
const path = '/v1/projects/p/locations/us-central1/publishers/google/models/veo-x:predictLongRunning';
let outcome: object;
try {
  reader.acceptJson(body, veoImageLocator('google', 'POST', path));
  outcome = { outcome: 'accepted' };
} catch (error) {
  outcome = { outcome: 'refused', code: (error as { code?: string }).code };
}
rmSync(root, { recursive: true, force: true });
console.log(
  JSON.stringify({ ...outcome, pngMiB: Math.round(png.length / 1048576), bodyMiB: Math.round(body.length / 1048576) }),
);
