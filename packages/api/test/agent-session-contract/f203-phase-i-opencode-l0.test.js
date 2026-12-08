import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, test } from 'node:test';

const projectRoot = resolve(import.meta.dirname, '../../../..');
const projectOpenCodeConfigPath = join(projectRoot, 'opencode.json');
const projectOpenCodeInstructionsPath = join(projectRoot, 'OPENCODE.md');
const hasProjectOpenCodeRuntimeFiles =
  existsSync(projectOpenCodeConfigPath) && existsSync(projectOpenCodeInstructionsPath);
const projectRuntimeInvariantOptions = hasProjectOpenCodeRuntimeFiles
  ? {}
  : {
      skip: 'public checkout does not include local OpenCode runtime config files; committed template tests still run',
    };

describe('F203 Phase I — golden-chinchilla workflow triggers', () => {
  // This test uses the compile CLI to verify workflow is not empty
  test('opencode catId compiles with workflow triggers (not fallback empty)', async () => {
    const { compileL0 } = await import('../../../../scripts/compile-system-prompt-l0.mjs');
    const l0 = await compileL0({ catId: 'opencode' });

    assert.ok(l0.includes('金渐层家族治理'), 'must contain golden-chinchilla governance section');
    assert.ok(l0.includes('OMOC Sisyphus'), 'must mention OMOC orchestration boundary');
    assert.ok(!l0.includes('（无 per-breed 触发点配置）'), 'must NOT fall back to empty triggers');
  });

  test('opencode L0 contains identity block', async () => {
    const { compileL0 } = await import('../../../../scripts/compile-system-prompt-l0.mjs');
    const l0 = await compileL0({ catId: 'opencode' });

    assert.ok(l0.includes('金渐层'), 'must contain 金渐层 identity');
    assert.ok(l0.includes('@opencode'), 'must contain @opencode mention');
  });

  test('opencode L0 contains teammate roster', async () => {
    const { compileL0 } = await import('../../../../scripts/compile-system-prompt-l0.mjs');
    const l0 = await compileL0({ catId: 'opencode' });

    assert.ok(l0.includes('队友名册'), 'must contain teammate roster section');
    // opencode should not list itself in roster
    assert.ok(!l0.includes('| 金渐层'), 'opencode must not appear in its own roster');
  });

  test('opencode L0 contains governance', async () => {
    const { compileL0 } = await import('../../../../scripts/compile-system-prompt-l0.mjs');
    const l0 = await compileL0({ catId: 'opencode' });

    assert.ok(l0.includes('家规'), 'must contain governance section');
    assert.ok(l0.includes('Rule 0'), 'must contain Rule 0');
  });
});

// ── AC-I6: permission/plugin/compaction not broken ──

describe('F203 Phase I — OpenCode runtime invariants (AC-I6)', () => {
  test('project opencode.json still has permission.question=deny', projectRuntimeInvariantOptions, () => {
    const config = JSON.parse(readFileSync(projectOpenCodeConfigPath, 'utf8'));

    assert.strictEqual(
      config.permission?.question,
      'deny',
      'permission.question must remain "deny" — enforcement is in config, not OPENCODE.md prose',
    );
  });

  test('project opencode.json still has OMOC plugin', projectRuntimeInvariantOptions, () => {
    const config = JSON.parse(readFileSync(projectOpenCodeConfigPath, 'utf8'));

    const plugins = config.plugin ?? config.plugins ?? [];
    const hasOmoc = plugins.some((p) => typeof p === 'string' && p.includes('oh-my-opencode'));
    assert.ok(hasOmoc, 'OMOC plugin must be preserved in project opencode.json');
  });

  test('project opencode.json still has compaction config', projectRuntimeInvariantOptions, () => {
    const config = JSON.parse(readFileSync(projectOpenCodeConfigPath, 'utf8'));

    assert.ok(config.compaction, 'compaction config must be preserved');
    assert.strictEqual(config.compaction.auto, true, 'compaction.auto must remain true');
  });

  test('OPENCODE.md still exists and contains interaction channel rules', projectRuntimeInvariantOptions, () => {
    const content = readFileSync(projectOpenCodeInstructionsPath, 'utf8');

    assert.ok(content.includes('question'), 'OPENCODE.md must document question tool deny');
    assert.ok(content.includes('cat_cafe_create_rich_block'), 'OPENCODE.md must document rich block alternative');
  });
});
