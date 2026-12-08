import { createHash } from 'node:crypto';
import type { EmbeddingDeployment, EmbeddingRecipe } from '../../config/embedding/embedding-generation-config.js';
import type { EmbedConfig } from './interfaces.js';
import { vectorGenerationTables } from './vector-generation-tables.js';

export {
  type EmbeddingDeployment,
  type EmbeddingRecipe,
  readEmbeddingDeployment,
  requireLoopbackEmbeddingEndpoint,
  resolveRetainedG0Endpoint,
} from '../../config/embedding/embedding-generation-config.js';

export function embeddingRecipeFingerprint(recipe: EmbeddingRecipe): string {
  return createHash('sha256')
    .update(JSON.stringify(Object.fromEntries(Object.entries(recipe).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))))
    .digest('hex');
}

export function generationEmbedConfig(
  config: EmbedConfig,
  deployment: EmbeddingDeployment,
  id = deployment.activeId,
): EmbedConfig {
  const entry = deployment.generations[vectorGenerationTables(id).generationId];
  if (!entry) throw new Error('Embedding generation is not configured');
  if (!entry.recipe) {
    if (id !== 'g0') throw new Error('Embedding representation recipe is required');
    return { ...config, generationId: 'g0' };
  }
  const maxModelMemMb = entry.runtime.maxModelMemMb;
  if (!Number.isSafeInteger(maxModelMemMb) || !maxModelMemMb || maxModelMemMb < 1 || entry.runtime.cacheMb !== 0) {
    throw new Error('Embedding generation memory limit has not been validated');
  }
  return {
    ...config,
    generationId: id,
    embedModel: entry.recipe.modelId,
    embedModelRev: entry.recipe.modelRevision,
    embedDim: entry.recipe.dim,
    representationFingerprint: embeddingRecipeFingerprint(entry.recipe),
    maxModelMemMb,
    queryInstruction: entry.recipe.queryInstruction,
  };
}
