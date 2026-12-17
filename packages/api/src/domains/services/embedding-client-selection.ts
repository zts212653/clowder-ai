import {
  generationEmbedConfig,
  readEmbeddingDeployment,
  resolveRetainedG0Endpoint,
} from '../../config/embedding/embedding-generation-config.js';
import {
  type EmbeddingRuntimeConfig,
  EmbeddingService,
  type IEmbeddingService,
  resolveEmbedConfig,
} from './EmbeddingService.js';

export type RetainedEmbeddingIdentity = { modelId: string; dim: number };

/** Model transport activation is independent of whichever index is consuming it. */
export function createConfiguredEmbeddingClient(
  create: (config: EmbeddingRuntimeConfig) => IEmbeddingService = (config) => new EmbeddingService(config),
) {
  let active: { service: IEmbeddingService; controller: AbortController } | undefined;
  let retained:
    | {
        key: string;
        service: IEmbeddingService;
        controller: AbortController;
        ready: Promise<IEmbeddingService | undefined>;
      }
    | undefined;
  let mode: EmbeddingRuntimeConfig['embedMode'] = 'off';
  const deactivate = () => {
    active?.controller.abort();
    active?.service.dispose();
    retained?.controller.abort();
    retained?.service.dispose();
    active = undefined;
    retained = undefined;
    mode = 'off';
  };
  return {
    deactivate,
    getMode: () => mode,
    getService: () => active?.service,
    getGenerationSelection() {
      let desired: 'g0' | 'g1' | 'unknown' = 'unknown';
      try {
        desired = readEmbeddingDeployment().activeId;
      } catch {
        // Invalid deployment intent is not an effective generation.
      }
      const current = active?.service;
      const fallback = retained?.service;
      return {
        desired,
        ...(current?.isReady() ? { active: current.getModelInfo() } : {}),
        ...(fallback?.isReady() ? { retained: fallback.getModelInfo() } : {}),
      };
    },
    getRetained(known: RetainedEmbeddingIdentity) {
      if (mode !== 'on') return;
      const endpoint = resolveRetainedG0Endpoint(readEmbeddingDeployment());
      if (!endpoint) return;
      const key = JSON.stringify([endpoint, known.modelId, known.dim]);
      if (retained?.key === key && !retained.controller.signal.aborted) return retained.ready;
      retained?.controller.abort();
      retained?.service.dispose();
      const controller = new AbortController();
      const service = create({
        ...resolveEmbedConfig({ embedMode: 'on', embedModel: known.modelId, embedDim: known.dim }),
        generationId: 'g0',
        embedUrl: endpoint,
      });
      const ready = service
        .load(controller.signal)
        .then(() => {
          if (controller.signal.aborted || !service.isReady()) return;
          const model = service.getModelInfo();
          if ((model.generationId ?? 'g0') === 'g0' && model.modelId === known.modelId && model.dim === known.dim)
            return service;
          service.dispose();
        })
        .catch(() => undefined);
      retained = { key, service, controller, ready };
      void ready.then((loaded) => {
        if (!loaded && retained?.controller === controller) {
          service.dispose();
          retained = undefined;
        }
      });
      return ready;
    },
    async activate(modeToUse: 'shadow' | 'on', configuredModel?: string) {
      const config = generationEmbedConfig(resolveEmbedConfig({ embedMode: modeToUse }), readEmbeddingDeployment());
      if (config.generationId === 'g0' && configuredModel) config.embedModel = configuredModel;

      deactivate();
      mode = modeToUse;
      const controller = new AbortController();
      const service = create(config);
      active = { service, controller };
      await service.load(controller.signal);
      if (controller.signal.aborted || !service.isReady()) return;
      const model = service.getModelInfo();
      if (
        model.dim !== config.embedDim ||
        (model.generationId ?? 'g0') !== config.generationId ||
        (config.generationId === 'g0' && configuredModel && model.modelId !== configuredModel)
      ) {
        service.dispose();
        if (active?.service === service) active = undefined;
      }
    },
  };
}
