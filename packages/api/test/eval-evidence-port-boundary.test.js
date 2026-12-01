import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * F333 切片 T6-B — `harness-eval` 不得再引用进化域（`capability-evolution`）。
 *
 * 守卫按**解析后的目标路径**判定，因此 `harness-eval/measurement/capability-evolution/`
 * 这个自己的子目录不会被误判；同时覆盖 `import()`、模板字面量与 `require()`。
 * 本项目是 `.test.js`，会进入公共测试发现。
 */

const apiRoot = fileURLToPath(new URL('../src/', import.meta.url));
const HARNESS_ROOT = join(apiRoot, 'infrastructure', 'harness-eval');
const EVOLUTION_ROOT = join(apiRoot, 'infrastructure', 'capability-evolution');

function collectTypeScriptFiles(directory, files = []) {
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) collectTypeScriptFiles(full, files);
    else if (entry.endsWith('.ts')) files.push(full);
  }
  return files;
}

// Covers `from '...'`, bare side-effect `import '...'`, `import('...')` and `require('...')`.
const SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"`]([^'"`]+)['"`]/g;

function specifiersOf(text) {
  return [...text.matchAll(SPECIFIER)].map((match) => match[1]);
}

function escapesEvolutionDomain(file, specifier) {
  if (!specifier.startsWith('.')) return false;
  const target = resolve(dirname(file), specifier).replaceAll('\\', '/');
  return (
    target.startsWith(EVOLUTION_ROOT.replaceAll('\\', '/')) && !target.startsWith(HARNESS_ROOT.replaceAll('\\', '/'))
  );
}

describe('F333 T6-B: harness-eval must not import the evolution domain', () => {
  it('resolves every harness-eval import away from capability-evolution', () => {
    const offenders = [];
    for (const file of collectTypeScriptFiles(HARNESS_ROOT)) {
      for (const specifier of specifiersOf(readFileSync(file, 'utf8'))) {
        if (escapesEvolutionDomain(file, specifier)) offenders.push(`${file} -> ${specifier}`);
      }
    }
    assert.deepEqual(offenders, [], `cross-domain imports must go through the Host port: ${offenders.join(', ')}`);
  });

  it('detects static, dynamic, template and require forms', () => {
    const samples = [
      "import type { X } from '../../../capability-evolution/read-model/program-projection.js';",
      "import '../../../capability-evolution/read-model/program-projection.js';",
      "const m = await import('../../../capability-evolution/read-model/program-projection.js');",
      'const m = await import(`../../../capability-evolution/read-model/program-projection.js`);',
      "const m = require('../../../capability-evolution/read-model/program-projection.js');",
    ];
    for (const sample of samples) assert.equal(specifiersOf(sample).length, 1, sample);
    const ownSubdirectory = resolve(HARNESS_ROOT, 'measurement/capability-evolution/x.ts');
    assert.equal(ownSubdirectory.startsWith(HARNESS_ROOT), true);
  });

  it('keeps the Host evidence port free of both domains', () => {
    const port = readFileSync(join(apiRoot, 'infrastructure', 'eval-evidence', 'eval-evidence-port.ts'), 'utf8');
    const domainSpecifiers = specifiersOf(port).filter((specifier) =>
      /capability-evolution|harness-eval/.test(specifier),
    );
    assert.deepEqual(domainSpecifiers, [], 'the Host port may only reuse shared types');
  });
});
