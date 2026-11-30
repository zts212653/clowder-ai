import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * F333 切片 T5-B — `collaborative-content` 只能在端口文件里接触 `video-studio/project`。
 * 运行期装配由视频域自己的 `createVideoProjectComposition` 完成，经组合根注入。
 */

const domainRoot = fileURLToPath(new URL('../src/domains/collaborative-content/', import.meta.url));
const PORT_RELATIVE = 'ports/project-source.ts';
const FORBIDDEN = 'video-studio/project/';

function collectTypeScriptFiles(directory: string, files: string[] = []): string[] {
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) collectTypeScriptFiles(full, files);
    else if (entry.endsWith('.ts')) files.push(full);
  }
  return files;
}

function source(absolutePath: string): string {
  return readFileSync(absolutePath, 'utf8');
}

test('only the project-source port may reference video-studio/project', () => {
  const offenders = collectTypeScriptFiles(domainRoot)
    .map((file) => ({ file, text: source(file) }))
    .filter(({ text }) => text.includes(FORBIDDEN))
    .map(({ file }) => relative(domainRoot, file).replaceAll('\\', '/'))
    .filter((relativePath) => relativePath !== PORT_RELATIVE);
  assert.deepEqual(offenders, [], `direct video-studio/project references must go through the port: ${offenders}`);
});

test('the port stays type-only so the Host never loads the video domain', () => {
  const port = source(join(domainRoot, PORT_RELATIVE));
  assert.doesNotMatch(port, /^import\b/m, 'the port must not have value imports');
  const typeReExports = port.match(/export type\s*\{[^}]*\}\s*from\s*'[^']*video-studio\/project\/[a-z-]+\.js'/g) ?? [];
  const projectSpecifiers = port.match(/video-studio\/project\/[a-z-]+\.js'/g) ?? [];
  assert.ok(projectSpecifiers.length > 0, 'the port must re-export the project contract');
  assert.equal(
    typeReExports.length,
    projectSpecifiers.length,
    'every video-studio/project reference must be a type-only re-export',
  );
});

test('runtime composition is injected, not constructed, and the app root owns wiring', () => {
  const composition = source(join(domainRoot, 'runtime-composition.ts'));
  assert.doesNotMatch(composition, new RegExp(FORBIDDEN.replaceAll('/', '\\/')));
  assert.match(composition, /projectSources:\s*ProjectSources/);
  const appRoot = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.match(appRoot, /createVideoProjectComposition\(/);
  assert.match(appRoot, /projectSources:\s*videoProjectComposition/);
});
