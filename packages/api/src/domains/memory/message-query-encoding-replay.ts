import type { EmbedModelInfo, IEmbeddingService } from './interfaces.js';
import type { SearchEmbeddingCapability } from './search-embedding-capability.js';

/** Owned by one message read. Only its permitted post-KNN repeat may consume the saved query. */
export class MessageQueryEncodingReplay {
  private saved?: { input: string; model: string; vector: Float32Array };
  reused = false;

  capture(capability: SearchEmbeddingCapability, model: EmbedModelInfo): IEmbeddingService {
    let calls = 0;
    return {
      ...capability,
      embed: async (texts, signal) => {
        calls++;
        this.saved = undefined;
        const input = texts.length === 1 ? texts[0] : undefined;
        const vectors = await capability.embed(texts, signal);
        if (calls === 1 && input !== undefined && vectors.length === 1 && !signal?.aborted) {
          const vector = vectors[0];
          if (
            vector instanceof Float32Array &&
            vector.length > 0 &&
            vector.length === model.dim &&
            vector.every(Number.isFinite)
          ) {
            this.saved = { input, model: JSON.stringify(model), vector: new Float32Array(vector) };
          }
        }
        return vectors;
      },
    };
  }

  forRepeat(
    capability: SearchEmbeddingCapability,
    model: EmbedModelInfo,
    originalStillBound: () => boolean,
  ): IEmbeddingService {
    return {
      ...capability,
      embed: async (texts, signal) => {
        const saved = this.saved;
        this.saved = undefined;
        signal?.throwIfAborted();
        if (
          saved &&
          texts.length === 1 &&
          texts[0] === saved.input &&
          originalStillBound() &&
          capability.isReady() &&
          JSON.stringify(model) === saved.model
        ) {
          capability.assertCurrent();
          this.reused = true;
          return [saved.vector];
        }
        return capability.embed(texts, signal);
      },
    };
  }
}
