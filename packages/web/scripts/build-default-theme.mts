import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackage, themeRoots } from '../../api/src/domains/console-themes/packages.js';

const { pdlBundles } = createRequire(import.meta.url)(
  '../src/pdl/pdl-assets.ts',
) as typeof import('../src/pdl/pdl-assets.js');

const publicRoot = fileURLToPath(new URL('../public/', import.meta.url));
const builtinRoot = join(publicRoot, 'pdl/themes');
const roots = themeRoots(publicRoot, builtinRoot);
const pack = await readPackage({ ...roots, custom: builtinRoot }, 'default');
for (const asset of Object.values(pack.assets)) {
  asset.src = asset.src.replace('/api/console-themes/packages/', '/pdl/themes/');
}

const output = join(publicRoot, 'vendor/pdl/default-theme.json');
await mkdir(dirname(output), { recursive: true });
await writeFile(output, JSON.stringify(pack));

// Preserve classic script scope and declaration order, including a boundary after trailing comments.
for (const { files, path, separator } of Object.values(pdlBundles)) {
  const sources = await Promise.all(files.map((file) => readFile(join(publicRoot, file), 'utf8')));
  await writeFile(join(publicRoot, path), sources.join(separator));
}
