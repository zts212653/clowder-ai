import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

/**
 * F333 切片 T5-A — `EmbeddingService` 与 `domains/services` 的隐性反向强耦合已切开。
 * 目标（D3-②）：memory 不再 import `domains/services`；通用服务注册表不再 import
 * memory；历史调用点经 `domains/services/*` 的 re-export 仍是同一实现。
 */

const readSrc = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('F333 T5-A: memory <-> domains/services decoupling', () => {
  it('keeps the memory embedding path off domains/services', () => {
    for (const file of [
      '../../src/domains/memory/EmbeddingService.ts',
      '../../src/domains/memory/embedding-generation-config.ts',
    ]) {
      assert.doesNotMatch(readSrc(file), /from\s+['"][^'"]*\/services\//, `${file} must not import domains/services`);
    }
  });

  it('keeps the shared service registry off the memory domain', () => {
    for (const file of [
      '../../src/infrastructure/service-registry/service-config.ts',
      '../../src/infrastructure/service-registry/service-manifest.ts',
      '../../src/infrastructure/service-registry/loopback-url.ts',
    ]) {
      assert.doesNotMatch(readSrc(file), /from\s+['"][^'"]*\/memory\//, `${file} must not import domains/memory`);
    }
  });

  it('keeps the legacy domains/services path a thin re-export of the same binding', async () => {
    const legacy = await import('../../dist/domains/services/service-config.js');
    const registry = await import('../../dist/infrastructure/service-registry/service-config.js');
    assert.equal(legacy.getServiceConfig, registry.getServiceConfig);
    assert.equal(legacy.setServiceConfig, registry.setServiceConfig);
  });

  it('still overlays the active generation recipe model from the deployment envelope', async () => {
    const { readEmbeddingDeployment } = await import('../../dist/domains/memory/embedding-generation-config.js');
    const { getServiceConfig } = await import('../../dist/infrastructure/service-registry/service-config.js');
    const deployment = readEmbeddingDeployment();
    const recipe = deployment.generations[deployment.activeId].recipe;
    if (!recipe) return;
    assert.equal(getServiceConfig('embedding-model')?.selectedModel, recipe.modelId);
  });
});
