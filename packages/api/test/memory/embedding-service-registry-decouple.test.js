import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

/**
 * F333 切片 T5-A — `EmbeddingService` 与 `domains/services` 的隐性反向强耦合已切开。
 * 目标（D3-②）：memory 不再引用 `domains/services`；共享注册表不再引用 memory；
 * 历史调用点经 `domains/services/*` 的 re-export 仍是同一实现。
 *
 * 砚砚 review：守卫必须覆盖 `import(...)`/`require()` 这类动态形式；代际 ID 校验
 * 必须落在共享配置边界，且用**有效 G1 / 无效 ID** 夹具显式验证（真实部署的 g0
 * recipe 为 null，会掩盖模型覆盖路径）。
 */

const readSrc = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8');
const REGISTRY_MODULES = '(?:loopback-url|service-config|service-manifest)';
const quotedReference = (body) => new RegExp(`['"][^'"\\n]*${body}`);

const tempDir = mkdtempSync(join(tmpdir(), 't5a-decouple-'));
after(() => rmSync(tempDir, { recursive: true, force: true }));

function generation(recipeModelId) {
  return {
    recipe: recipeModelId
      ? {
          version: 1,
          modelId: recipeModelId,
          modelRevision: 'main',
          modelConfigSha256: 'a'.repeat(64),
          weightsSha256: 'b'.repeat(64),
          quantization: '8bit',
          tokenizerSha256: 'c'.repeat(64),
          tokenizerConfigSha256: 'd'.repeat(64),
          backend: 'mlx',
          backendVersion: '1',
          backendCodeSha256: 'e'.repeat(64),
          mlxVersion: '1',
          queryInstruction: 'query',
          documentInstruction: 'document',
          textCharacterLimit: 4096,
          tokenLimit: 8192,
          pooling: 'mean',
          nativeDim: 4,
          dim: 4,
          normalization: 'l2',
        }
      : null,
    runtime: { maxModelMemMb: 1024, cacheMb: 0 },
  };
}

function deployment(overrides = {}) {
  return {
    version: 1,
    activeId: 'g1',
    retainedIds: ['g0', 'g1'],
    buildTargetId: 'g1',
    generations: { g0: generation(null), g1: generation('Qwen/Qwen3-Embedding-4B') },
    ...overrides,
  };
}

function writeFixture(name, value) {
  const path = join(tempDir, name);
  writeFileSync(path, JSON.stringify(value));
  return pathToFileURL(path);
}

describe('F333 T5-A: memory <-> domains/services decoupling', () => {
  it('keeps the memory embedding path off domains/services', () => {
    for (const file of [
      '../../src/domains/memory/EmbeddingService.ts',
      '../../src/domains/memory/embedding-generation-config.ts',
    ]) {
      const source = readSrc(file);
      assert.doesNotMatch(
        source,
        quotedReference(`\\.\\./services/${REGISTRY_MODULES}`),
        `${file} must not reference domains/services (static import, import(), or require)`,
      );
    }
  });

  it('keeps the shared service registry off the memory domain', () => {
    for (const file of [
      '../../src/infrastructure/service-registry/service-config.ts',
      '../../src/infrastructure/service-registry/service-manifest.ts',
      '../../src/infrastructure/service-registry/loopback-url.ts',
    ]) {
      assert.doesNotMatch(readSrc(file), quotedReference('/memory/'), `${file} must not reference the memory domain`);
    }
  });

  it('routes the Host startup entry and the audio proxy through the shared registry', () => {
    const startup = readSrc('../../src/index.ts');
    assert.doesNotMatch(
      startup,
      quotedReference(`domains/services/${REGISTRY_MODULES}`),
      'src/index.ts must not import the registry through the domains/services shims',
    );
    assert.match(startup, quotedReference('infrastructure/service-registry/service-config'));

    const audioProxy = readSrc('../../src/routes/audio-proxy.ts');
    assert.doesNotMatch(audioProxy, quotedReference(`domains/services/${REGISTRY_MODULES}`));
    assert.match(audioProxy, quotedReference('infrastructure/service-registry/service-config'));
    assert.match(audioProxy, quotedReference('infrastructure/service-registry/service-manifest'));
  });

  it('keeps the legacy domains/services path a thin re-export of the same binding', async () => {
    const legacy = await import('../../dist/domains/services/service-config.js');
    const registry = await import('../../dist/infrastructure/service-registry/service-config.js');
    assert.equal(legacy.getServiceConfig, registry.getServiceConfig);
    assert.equal(legacy.setServiceConfig, registry.setServiceConfig);
  });

  it('rejects unknown active, retained and build-target generation ids at the config boundary', async () => {
    const { readEmbeddingDeploymentFile } = await import('../../dist/config/embedding-deployment.js');
    const cases = [
      ['active', { activeId: 'g9' }],
      ['buildTarget', { buildTargetId: 'g9' }],
      ['retained', { retainedIds: ['g0', 'g9'] }],
    ];
    for (const [label, overrides] of cases) {
      const fixture = writeFixture(`invalid-${label}.json`, deployment(overrides));
      assert.throws(() => readEmbeddingDeploymentFile(fixture), /Invalid embedding deployment/, label);
    }
  });

  it('accepts a valid G1 deployment and overlays its active recipe model', async () => {
    const { readEmbeddingDeploymentFile } = await import('../../dist/config/embedding-deployment.js');
    const { overlayEmbeddingGenerationModel } = await import(
      '../../dist/infrastructure/service-registry/service-config.js'
    );
    const parsed = readEmbeddingDeploymentFile(writeFixture('g1-active.json', deployment()));
    assert.equal(parsed.activeId, 'g1');
    const overlaid = overlayEmbeddingGenerationModel({ enabled: true, installStatus: 'installed' }, parsed);
    assert.equal(overlaid?.selectedModel, 'Qwen/Qwen3-Embedding-4B');
    assert.equal(overlaid?.enabled, true, 'the persisted config must be preserved');
  });

  it('keeps the persisted config when the active generation has no recipe', async () => {
    const { readEmbeddingDeploymentFile } = await import('../../dist/config/embedding-deployment.js');
    const { overlayEmbeddingGenerationModel } = await import(
      '../../dist/infrastructure/service-registry/service-config.js'
    );
    const parsed = readEmbeddingDeploymentFile(
      writeFixture('g0-no-recipe.json', deployment({ activeId: 'g0', retainedIds: ['g0'], buildTargetId: 'g0' })),
    );
    assert.equal(overlayEmbeddingGenerationModel(undefined, parsed), undefined);
    const persisted = { enabled: true, installStatus: 'installed' };
    assert.equal(overlayEmbeddingGenerationModel(persisted, parsed), persisted);
  });

  it('reads the shipped deployment through the default path', async () => {
    const { readEmbeddingDeploymentFile } = await import('../../dist/config/embedding-deployment.js');
    const parsed = readEmbeddingDeploymentFile();
    assert.equal(parsed.version, 1);
    assert.ok(['g0', 'g1'].includes(parsed.activeId), `unexpected active generation: ${parsed.activeId}`);
  });
});
