import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry, createCatId } from '@cat-cafe/shared';

test('built-in prompt assets use the runtime root when the API starts outside it', async (t) => {
  const runtimeRoot = fileURLToPath(new URL('../../../', import.meta.url));
  const workspace = join(tmpdir(), `clowder-runtime-prompt-${randomUUID()}`);
  t.mock.method(process, 'cwd', () => workspace);
  const previous = process.env.CAT_CAFE_RUNTIME_ROOT;
  process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
  t.after(() => {
    if (previous === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
    else process.env.CAT_CAFE_RUNTIME_ROOT = previous;
  });
  const id = createCatId('runtime-assets-fixture');
  const roleDescription = 'Preserve the role identity outside the installation directory';
  catRegistry.register(id, {
    id,
    name: 'Runtime fixture',
    displayName: 'Runtime fixture',
    roleDescription,
    personality: '',
    avatar: '/fixture.png',
    color: { primary: '#123456', secondary: '#abcdef' },
    mentionPatterns: ['@runtime-assets-fixture'],
    clientId: 'anthropic',
    defaultModel: 'fixture-model',
  });
  const [pipeline, templates] = await Promise.all([
    import('../src/domains/prompt-hooks/PipelinePromptBuilder.js'),
    import('../src/domains/cats/services/context/prompt-template-loader.js'),
  ]);
  t.after(() => {
    pipeline.resetPipelineSingleton();
    catRegistry.reset();
  });
  assert.ok(pipeline.buildStaticIdentityViaHookPipeline(id).includes(roleDescription));
  assert.equal(templates.TEMPLATES_DIR, join(runtimeRoot, 'assets', 'prompt-templates'));
  assert.equal(templates.TEMPLATE_OVERLAYS_DIR, join(workspace, '.cat-cafe', 'prompt-overlays'));
});
