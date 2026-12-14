import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { currentScheduledAction } from '../../carrier/plugin-schedule-context.js';

export interface DocumentEncoding {
  readonly bindingId: string;
  readonly model: {
    readonly modelId: string;
    readonly modelRev: string;
    readonly dim: number;
    readonly generationId?: string;
    readonly representationFingerprint?: string;
  };
  readonly vector: readonly number[];
}

export interface PluginDocumentEncoderHost {
  encode(input: { readonly text: string }): Promise<DocumentEncoding | null>;
  isCurrent(input: { readonly bindingId: string }): Promise<boolean>;
}

interface DocumentEmbeddingService {
  isReady(): boolean;
  getModelInfo(): DocumentEncoding['model'];
  embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]>;
}

export interface DocumentEncoderProfile {
  readonly schedules: ReadonlyMap<string, string>;
  getService(): DocumentEmbeddingService | undefined;
}

const encodeInput = z.object({ text: z.string().min(1) }).strict();
const bindingInput = z.object({ bindingId: z.string().uuid() }).strict();

function sameModel(left: DocumentEncoding['model'], right: DocumentEncoding['model']) {
  return (
    left.modelId === right.modelId &&
    left.modelRev === right.modelRev &&
    left.dim === right.dim &&
    left.generationId === right.generationId &&
    left.representationFingerprint === right.representationFingerprint
  );
}

export function createPluginDocumentEncoder(options: {
  readonly pluginInstanceId: string;
  readonly assertCurrent: () => Promise<void>;
  readonly profile: DocumentEncoderProfile;
}): PluginDocumentEncoderHost {
  const { pluginInstanceId, profile } = options;
  type Occurrence = NonNullable<ReturnType<typeof currentScheduledAction>>;
  type Binding = {
    readonly service: DocumentEmbeddingService;
    readonly model: DocumentEncoding['model'];
    readonly id: string;
  };
  const bindings = new WeakMap<Occurrence, Binding>();
  const current = ({ service, model }: Binding) =>
    profile.getService() === service && service.isReady() && sameModel(service.getModelInfo(), model);
  const admit = async () => {
    const occurrence = currentScheduledAction(pluginInstanceId);
    if (!occurrence || profile.schedules.get(occurrence.contributionId) !== occurrence.method)
      throw new Error('Document encoding requires an admitted schedule');
    await options.assertCurrent();
    occurrence.signal.throwIfAborted();
    return occurrence;
  };
  return {
    async encode(value) {
      const { text } = encodeInput.parse(value);
      const occurrence = await admit();
      const service = profile.getService();
      if (!service?.isReady()) return null;
      const model = structuredClone(service.getModelInfo());
      const [vector] = await service.embed([text], occurrence.signal);
      await options.assertCurrent();
      occurrence.signal.throwIfAborted();
      const previous = bindings.get(occurrence);
      const binding =
        previous && previous.service === service && sameModel(previous.model, model)
          ? previous
          : { service, model, id: randomUUID() };
      if (!current(binding) || !vector || vector.length !== model.dim || !vector.every(Number.isFinite)) return null;
      bindings.set(occurrence, binding);
      const { modelId, modelRev, dim, generationId, representationFingerprint } = model;
      return {
        bindingId: binding.id,
        model: { modelId, modelRev, dim, generationId, representationFingerprint },
        vector: [...vector],
      };
    },
    async isCurrent(value) {
      const { bindingId } = bindingInput.parse(value);
      const occurrence = await admit();
      const binding = bindings.get(occurrence);
      return !!binding && binding.id === bindingId && current(binding);
    },
  };
}
