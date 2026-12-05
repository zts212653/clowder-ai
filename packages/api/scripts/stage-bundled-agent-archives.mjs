import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Build the paired plugin checkout with `npm run pack:h9-agents -- <absolute-directory>` first.
const directory = process.argv[2];
assert.ok(directory && isAbsolute(directory), 'usage: stage-bundled-agent-archives.mjs <absolute-archive-directory>');
const { packages } = JSON.parse(await readFile(join(directory, 'agent-archives.json'), 'utf8'));
assert.ok(Array.isArray(packages) && packages.length === 7, 'expected seven official Agent archives');
const sourceRoot = fileURLToPath(new URL('../src/domains/plugin/', import.meta.url));
const targets = new Set();
const staged = await Promise.all(
  packages.map(async (row) => {
    assert.match(row.pluginId, /^official\.agent-[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    assert.match(row.version, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
    const slug = row.pluginId.slice('official.'.length);
    assert.equal(row.packageName, `@clowder-ai/${slug}`);
    assert.equal(row.filename, `clowder-ai-${slug}-${row.version}.tgz`);
    const target = join(sourceRoot, 'bundled-packages', row.pluginId, row.version, 'package.tgz');
    assert.ok(!targets.has(row.pluginId), `duplicate Agent package identity: ${row.pluginId}`);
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

for (const { target, bytes } of staged) {
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, bytes);
}
await writeFile(
  join(sourceRoot, 'bundled-agent-archive-inputs.json'),
  `${JSON.stringify({ packages: staged.map(({ row }) => row) }, null, 2)}\n`,
);
