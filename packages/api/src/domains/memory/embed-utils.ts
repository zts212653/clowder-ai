import { embedCurrentDocuments } from './embed-current-documents.js';
import { observeIndexCommit } from './index-yield-workload.js';
import type { EvidenceItem, IEmbeddingService } from './interfaces.js';
import { type PassageVectorStore, passageVectorKey } from './PassageVectorStore.js';
import type { SqliteEvidenceStore } from './SqliteEvidenceStore.js';
import type { VectorStore } from './VectorStore.js';
import type { VectorSourceSnapshot } from './vector-source-binding.js';

// Background indexing uses the existing small warmup batch, not the transport's
// 64-input maximum. Long document summaries also share the unchanged 3s deadline.
export const INDEX_EMBED_BATCH_SIZE = 8;

export interface EmbedPipelineContext {
  items: EvidenceItem[];
  embedding: IEmbeddingService;
  vectorStore: VectorStore;
  allDocsProvider?: () => EvidenceItem[];
  onVectorReset?: () => void;
  sourceStore?: SqliteEvidenceStore;
}

export async function embedIndexedItems(ctx: EmbedPipelineContext): Promise<void> {
  if (ctx.sourceStore) {
    await embedCurrentDocuments(ctx.sourceStore, ctx, new Set(), () => ctx.embedding.isReady());
    return;
  }
  if (ctx.items.length === 0) return;
  await ctx.embedding.reprobeIfNeeded();
  if (!ctx.embedding.isReady()) return;

  let toEmbed = ctx.items;

  if (ctx.allDocsProvider) {
    const consistency = ctx.vectorStore.checkMetaConsistency(ctx.embedding.getModelInfo());
    if (!consistency.consistent) {
      ctx.vectorStore.clearAll();
      ctx.onVectorReset?.();
      toEmbed = ctx.allDocsProvider();
    }
  }

  for (let offset = 0; offset < toEmbed.length; offset += INDEX_EMBED_BATCH_SIZE) {
    const batch = toEmbed.slice(offset, offset + INDEX_EMBED_BATCH_SIZE);
    const texts = batch.map((i) => `${i.title} ${i.summary ?? ''}`);
    const vectors = await ctx.embedding.embed(texts);
    for (let i = 0; i < batch.length; i++) {
      ctx.vectorStore.upsert(batch[i].anchor, vectors[i]);
    }
  }

  ctx.vectorStore.initMeta(ctx.embedding.getModelInfo());
}

export interface PassageEmbeddingRow {
  docAnchor: string;
  passageId: string;
  content: string;
  sourceSnapshot?: VectorSourceSnapshot;
}

export interface PassageEmbedPipelineContext {
  passages: PassageEmbeddingRow[];
  embedding: IEmbeddingService;
  passageVectorStore: PassageVectorStore;
  /** Optional canonical-writer fence for sources that can change during embedding. */
  commitBatch?: (passages: PassageEmbeddingRow[], vectors: Float32Array[]) => Promise<number> | Promise<void>;
}

export async function embedPassages(ctx: PassageEmbedPipelineContext): Promise<void> {
  if (ctx.passages.length === 0) return;
  await ctx.embedding.reprobeIfNeeded();
  if (!ctx.embedding.isReady()) return;

  for (let offset = 0; offset < ctx.passages.length; offset += INDEX_EMBED_BATCH_SIZE) {
    const batch = ctx.passages.slice(offset, offset + INDEX_EMBED_BATCH_SIZE);
    await observeIndexCommit(
      batch.length,
      async () => {
        const vectors = await ctx.embedding.embed(batch.map((p) => p.content));
        if (vectors.length !== batch.length) throw new Error('Incomplete passage encoder batch');
        if (ctx.commitBatch) {
          const committed = await ctx.commitBatch(batch, vectors);
          return typeof committed === 'number' ? committed : undefined;
        }
        for (let i = 0; i < batch.length; i++) {
          const passage = batch[i];
          ctx.passageVectorStore.upsert(passageVectorKey(passage.docAnchor, passage.passageId), vectors[i]);
        }
        return batch.length;
      },
      () => ({ model: JSON.stringify(ctx.embedding.getModelInfo()), sources: batch.map((p) => p.sourceSnapshot) }),
    );
  }
}
