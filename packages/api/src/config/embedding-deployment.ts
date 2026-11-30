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
  activeId: string;
  retainedIds: string[];
  buildTargetId: string;
  generations: Record<string, EmbeddingDeploymentGenerationFile>;
}

/** Read + parse the Host-owned deployment envelope (no generation-domain validation). */
export function readEmbeddingDeploymentFile(): EmbeddingDeploymentFile {
  const value = JSON.parse(
    readFileSync(new URL('../../runtime/services/embedding-generations.json', import.meta.url), 'utf8'),
  ) as EmbeddingDeploymentFile;
  if (value.version !== 1 || !Array.isArray(value.retainedIds)) throw new Error('Invalid embedding deployment');
  return value;
}
