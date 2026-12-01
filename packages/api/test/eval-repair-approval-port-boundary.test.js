import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * F333 切片 T6-C — `capability-evolution` 不得再引用 F266 修复审批契约。
 *
 * 守卫按**解析后的目标路径**判定，覆盖 `from`、裸副作用 `import`、`import()`、
 * 模板字面量与 `require()`。`infrastructure/eval-evidence/` 的 Host 契约是唯一入口。
 */

const srcRoot = fileURLToPath(new URL('../src/', import.meta.url));
const EVOLUTION_ROOT = join(srcRoot, 'infrastructure', 'capability-evolution');
const FORBIDDEN_TARGETS = [
  join(srcRoot, 'infrastructure', 'harness-eval', 'eval-repair-approval-contracts.ts'),
  join(srcRoot, 'infrastructure', 'harness-eval', 'eval-repair-approval-projection.ts'),
];

function collect(directory, files = []) {
  for (const entry of readdirSync(directory)) {
    const full = join(directory, entry);
    if (statSync(full).isDirectory()) collect(full, files);
    else if (entry.endsWith('.ts')) files.push(full);
  }
  return files;
}

const SPECIFIER = /(?:from\s+|import\s*\(\s*|import\s+|require\s*\(\s*)['"`]([^'"`]+)['"`]/g;

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

function specifiersOf(text) {
  return [...stripComments(text).matchAll(SPECIFIER)].map((match) => match[1]);
}

/** NodeNext specifiers carry `.js` while the checked files are `.ts`. */
function resolveTarget(file, specifier) {
  const target = resolve(dirname(file), specifier);
  return target.endsWith('.js') ? `${target.slice(0, -3)}.ts` : target;
}

function escapesApprovalContract(file, specifier) {
  if (!specifier.startsWith('.')) return false;
  return FORBIDDEN_TARGETS.includes(resolveTarget(file, specifier));
}

describe('F333 T6-C: capability-evolution must not import the F266 approval contract', () => {
  it('resolves every evolution import away from the harness-eval contract', () => {
    const offenders = [];
    for (const file of collect(EVOLUTION_ROOT)) {
      for (const specifier of specifiersOf(readFileSync(file, 'utf8'))) {
        if (escapesApprovalContract(file, specifier)) offenders.push(`${file} -> ${specifier}`);
      }
    }
    assert.deepEqual(offenders, [], `use the Host approval port instead: ${offenders.join(', ')}`);
  });

  it('detects static, bare, dynamic, template and require forms', () => {
    const samples = [
      "import { locateEvalRepairApproval } from '../../harness-eval/eval-repair-approval-contracts.js';",
      "import '../../harness-eval/eval-repair-approval-contracts.js';",
      "const m = await import('../../harness-eval/eval-repair-approval-contracts.js');",
      'const m = await import(`../../harness-eval/eval-repair-approval-contracts.js`);',
      "const m = require('../../harness-eval/eval-repair-approval-contracts.js');",
    ];
    for (const sample of samples) assert.equal(specifiersOf(sample).length, 1, sample);
  });

  it('keeps the Host approval port free of both domains', () => {
    const port = readFileSync(join(srcRoot, 'infrastructure', 'eval-evidence', 'eval-repair-approval-port.ts'), 'utf8');
    const domainSpecifiers = specifiersOf(port).filter((specifier) =>
      /capability-evolution|harness-eval/.test(specifier),
    );
    assert.deepEqual(domainSpecifiers, [], 'the Host port may only reuse shared types');
  });
});
