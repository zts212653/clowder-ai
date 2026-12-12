// Package-local PDL inventory. The published copy generalizes drive examples and disables cross-service loopback navigation.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

const out = 'src/web/pdl';
const source = 'cae0b5e2e7bd55a164844a7f458cc67828e5a9ea';
const digest = '2d917d2ba13ed08073e325f6128d83298b7b2e52b667c2f9cb6f35aea274799b';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export function inventory() {
  const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter(d => d.isFile()).map(d => {
    const full = join(d.parentPath, d.name);
    const path = relative(out, full).replaceAll('\\', '/');
    const data = readFileSync(full);
    const counted = ['.css','.js','.ts','.yaml','.html'].includes(extname(path));
    const lines = counted ? data.toString().split(/\r?\n/).length - Number(data.at(-1) === 10) : 0;
    return { path, sha256: sha(data), bytes: data.length, lines };
  }).sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  assert.equal(sha(JSON.stringify(files.map(f => [f.path, f.sha256]))), digest, 'PDL distribution changed');
  assert.equal(files.length, 94);
  assert.equal(files.reduce((n,f) => n + f.lines, 0), 59627);
  return { source, prefix: 'packages/web/public/pdl', out, digest, files };
}

if (import.meta.main) {
  const data = inventory();
  mkdirSync('reports/m31', { recursive: true });
  writeFileSync('reports/m31/pdl-assets.json', JSON.stringify(data, null, 2) + '\n');
  console.log({ files: data.files.length, digest: data.digest });
}
