import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Produce receipts in the paired Plugin checkout: pack:h9-agents for Agents, or
// node scripts/pack-bundled-features.mjs <absolute-directory> for --features.
const [directory, selection, ...extra] = process.argv.slice(2);
assert.ok(
  directory && isAbsolute(directory) && (selection === undefined || selection === '--features') && !extra.length,
  'usage: stage-bundled-agent-archives.mjs <absolute-archive-directory> [--features]',
);
const features = selection === '--features';
const group = features ? 'feature' : 'agent';
const { packages } = JSON.parse(await readFile(join(directory, `${group}-archives.json`), 'utf8'));
assert.ok(Array.isArray(packages) && packages.length === (features ? 6 : 7), `invalid ${group} archive count`);
const sourceRoot = fileURLToPath(new URL('../src/domains/plugin/', import.meta.url));
const receiptPath = join(sourceRoot, `bundled-${group}-archive-inputs.json`);
const targets = new Set();
const staged = await Promise.all(
  packages.map(async (row) => {
    assert.match(row.pluginId, /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)+$/u);
    assert.match(row.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
    assert.match(row.packageName, /^@clowder-ai\/[a-z0-9-]+$/u);
    const slug = row.packageName.slice('@clowder-ai/'.length);
    if (!features) {
      assert.match(row.pluginId, /^official\.agent-[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      assert.equal(row.pluginId, `official.${slug}`);
    }
    assert.equal(row.filename, `clowder-ai-${slug}-${row.version}.tgz`);
    assert.equal(row.manifest?.pluginId, row.pluginId);
    assert.equal(row.manifest?.version, row.version);
    assert.match(row.contentSri, /^sha512-[A-Za-z0-9+/]{86}==$/u);
    const target = join(sourceRoot, 'bundled-packages', row.pluginId, row.version, 'package.tgz');
    assert.ok(!targets.has(row.pluginId), `duplicate bundled package identity: ${row.pluginId}`);
    targets.add(row.pluginId);
    const source = join(directory, row.filename);
    assert.ok((await lstat(source)).isFile(), `package archive must be a regular file: ${row.filename}`);
    const bytes = await readFile(source);
    assert.equal(bytes.byteLength, row.size, `producer archive size: ${row.filename}`);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), row.sha256, `producer SHA-256: ${row.filename}`);
    assert.equal(
      `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      row.sri,
      `producer SRI: ${row.filename}`,
    );
    return { row, target, bytes };
  }),
);

const output = { packages: staged.map(({ row }) => row) };
if (features) {
  assert.equal(
    output.packages.filter((row) => row.pluginId === 'official.feedback').length,
    1,
    'feature packages must contain exactly one public feedback package',
  );
}
for (const { target, bytes } of staged) {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}
await writeFile(receiptPath, `${JSON.stringify(output, null, 2)}\n`);
