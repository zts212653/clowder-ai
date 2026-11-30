import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * F333 切片 T5-B — `collaborative-content` 不得以任何形式引用 `video-studio/project`。
 *
 * 端口文件是 Host 自己的窄契约，视频实现由组合根注入。本项目是 `.test.js`，
 * 因此会进入公共测试发现（`test/**\/*.test.js`），不依赖手工执行。
 */

const domainRoot = fileURLToPath(new URL('../src/domains/collaborative-content/', import.meta.url));
const FORBIDDEN = /video-studio\/project\//;

function collectTypeScriptFiles(directory, files = []) {
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) collectTypeScriptFiles(full, files);
    else if (entry.endsWith('.ts')) files.push(full);
  }
  return files;
}

function domainSources() {
  return collectTypeScriptFiles(domainRoot).map((file) => ({
    path: relative(domainRoot, file).replaceAll('\\', '/'),
    text: readFileSync(file, 'utf8'),
  }));
}

describe('F333 T5-B: project-source port boundary', () => {
  it('forbids every video-studio/project reference in collaborative-content', () => {
    const offenders = domainSources()
      .filter(({ text }) => FORBIDDEN.test(text))
      .map(({ path }) => path);
    assert.deepEqual(offenders, [], `references must go through the Host port: ${offenders.join(', ')}`);
  });

  it('detects value, dynamic and template-literal reference forms', () => {
    // 砚砚 review probe: the previous guard only matched `from`, so a template-literal
    // import() slipped through. The detector is a plain path match, so every form counts.
    const samples = [
      "import { VideoProjectService } from '../video-studio/project/service.js';",
      "const mod = await import('../video-studio/project/service.js');",
      'const mod = await import(`../video-studio/project/service.js`);',
      "const mod = require('../video-studio/project/service.js');",
    ];
    for (const sample of samples) assert.match(sample, FORBIDDEN);
  });

  it('keeps the port free of video-project imports, including types', () => {
    const port = domainSources().find(({ path }) => path === 'ports/project-source.ts');
    assert.ok(port, 'the Host port must exist');
    assert.doesNotMatch(port.text, FORBIDDEN);
    assert.doesNotMatch(
      port.text,
      /^import\s+(?!type\b)[^\n]*video-studio\//m,
      'the port must not runtime-load the video domain',
    );
  });

  it('injects the project surface from the composition root', () => {
    const composition = domainSources().find(({ path }) => path === 'runtime-composition.ts');
    assert.ok(composition, 'the collaborative composition must exist');
    assert.match(composition.text, /projectSources:\s*ProjectSources/);
    assert.doesNotMatch(composition.text, /\bnew\s+VideoProject/);
    const appRoot = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    assert.match(appRoot, /createVideoProjectComposition\(/);
    assert.match(appRoot, /projectSources:\s*videoProjectComposition/);
    assert.match(appRoot, /projects:\s*videoProjectComposition\.projects/);
    assert.match(appRoot, /mediaSource:\s*videoProjectComposition\.projectMediaSource/);
  });
});
