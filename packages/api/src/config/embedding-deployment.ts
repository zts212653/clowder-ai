/**
 * F333 插件化波次 1 / D3-②（切片 T5-A）— embedding deployment envelope reader.
 *
 * `runtime/services/embedding-generations.json` 是 Host 运行期配置产物，不属于
 * memory 业务域。本模块只保留**信封级**解析与校验，供服务注册表（端口/模型解析）
 * 使用，从而切断 `domains/services` → `domains/memory` 的反向依赖。
 *
 * 生成代际（g0/g1）语义与物理表名仍归 memory：
 * `domains/memory/embedding-generation-config.ts` 在本模块之上补 generation-table
 * 校验，并提供带类型的内存侧视图。
 */

import { readFileSync } from 'node:fs';

/**
 * Allowed physical generation ids — the shared configuration boundary owns this
 * list (砚砚 review: unknown active/retained/build-target ids must be rejected
 * here, not by whichever domain happens to read the file). The physical table
 * mapping stays in memory (`domains/memory/vector-generation-tables`).
 */
export const EMBEDDING_GENERATION_IDS = ['g0', 'g1'] as const;
export type EmbeddingGenerationId = (typeof EMBEDDING_GENERATION_IDS)[number];

export interface EmbeddingDeploymentRecipeFile {
  modelId: string;
  [field: string]: unknown;
}

export interface EmbeddingDeploymentGenerationFile {
  recipe: EmbeddingDeploymentRecipeFile | null;
  runtime: { maxModelMemMb: number | null; cacheMb: 0; retainedEndpoint?: string | null };
}

export interface EmbeddingDeploymentFile {
  version: 1;
  activeId: EmbeddingGenerationId;
  retainedIds: EmbeddingGenerationId[];
  buildTargetId: EmbeddingGenerationId;
  generations: Record<EmbeddingGenerationId, EmbeddingDeploymentGenerationFile>;
}

function knownGenerationId(id: unknown): id is EmbeddingGenerationId {
  return typeof id === 'string' && (EMBEDDING_GENERATION_IDS as readonly string[]).includes(id);
}

/**
 * Read + parse the Host-owned deployment envelope.
 *
 * Validates that every referenced generation id (active / retained / build target)
 * is one this Host can address; physical table mapping remains a memory concern.
 * `source` is injectable for fixture tests only — production callers omit it.
 */
export function readEmbeddingDeploymentFile(
  source: string | URL = new URL('../../runtime/services/embedding-generations.json', import.meta.url),
): EmbeddingDeploymentFile {
  const value = JSON.parse(readFileSync(source, 'utf8')) as EmbeddingDeploymentFile;
  if (value.version !== 1 || !Array.isArray(value.retainedIds)) throw new Error('Invalid embedding deployment');
  if (!knownGenerationId(value.activeId)) throw new Error('Invalid embedding deployment');
  if (!knownGenerationId(value.buildTargetId)) throw new Error('Invalid embedding deployment');
  if (!value.retainedIds.every(knownGenerationId)) throw new Error('Invalid embedding deployment');
  return value;
}
