import { readFileSync } from 'node:fs';
import {
  type VectorGenerationId,
  vectorGenerationTables,
} from '@clowder-ai/plugin-memory-contract/vector-source-invalidation';

export interface EmbeddingRecipe {
  version: number;
  modelId: string;
  modelRevision: string;
  modelConfigSha256: string;
  weightsSha256: string;
  quantization: string;
  tokenizerSha256: string;
  tokenizerConfigSha256: string;
  backend: string;
  backendVersion: string;
  backendCodeSha256: string;
  mlxVersion: string;
  queryInstruction: string;
  documentInstruction: string;
  textCharacterLimit: number;
  tokenLimit: number;
  pooling: string;
  nativeDim: number;
  dim: number;
  normalization: string;
}
export interface EmbeddingDeployment {
  version: 1;
  activeId: VectorGenerationId;
  retainedIds: VectorGenerationId[];
  buildTargetId: VectorGenerationId;
  generations: Record<
    VectorGenerationId,
    {
      recipe: EmbeddingRecipe | null;
      runtime: { maxModelMemMb: number | null; cacheMb: 0; retainedEndpoint?: string | null };
    }
  >;
}

/** Versioned intent, not an active flag in each database or a build trigger. */
export function readEmbeddingDeployment(): EmbeddingDeployment {
  const value = JSON.parse(
    readFileSync(new URL('../../runtime/services/embedding-generations.json', import.meta.url), 'utf8'),
  ) as EmbeddingDeployment;
  if (value.version !== 1 || !Array.isArray(value.retainedIds)) throw new Error('Invalid embedding deployment');
  for (const id of [value.activeId, value.buildTargetId, ...value.retainedIds]) vectorGenerationTables(id);
  return value;
}
