import type { ReflectionOutputRecord } from '@clowder-ai/plugin-memory-contract/governance';
import type { FastifyInstance } from 'fastify';
import type { DynamicTaskStore } from '../../infrastructure/scheduler/DynamicTaskStore.js';
import type { TaskRunnerV2 } from '../../infrastructure/scheduler/TaskRunnerV2.js';
import { createPresentLoopTemplate } from '../../infrastructure/scheduler/templates/present-loop.js';
import type { TaskTemplate } from '../../infrastructure/scheduler/templates/types.js';
import { registerAutoDreamRoutes } from '../../routes/auto-dream.js';
import {
  type CallbackAutoDreamRouteDependencies,
  callbackAutoDreamRoutes,
} from '../../routes/callback-auto-dream-routes.js';
import { resolveCatTarget } from '../cats/services/agents/routing/cat-target-resolver.js';
import type { IMessageStore } from '../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../cats/services/stores/ports/ThreadStore.js';
import { type AutoDreamServices, createAutoDreamServices } from './AutoDreamServices.js';
import { CatLifeSettingsService } from './CatLifeSettingsService.js';
import type { DiaryReadWritePort } from './DiaryEvidenceProjector.js';
import { PresentLoopService } from './PresentLoopService.js';
import {
  type ProactiveCanonicalMessageBroadcaster,
  ProactiveRelationshipService,
} from './ProactiveRelationshipService.js';
import type { F255PendingCueSink } from './private-seed-contract.js';
import { DEFAULT_AWAKENED_LEASE_MS } from './store-config.js';

interface TemplateRegistrar {
  register(template: TaskTemplate): void;
  get(templateId: string): TaskTemplate | null;
}

export interface BootstrapAutoDreamOptions {
  app: FastifyInstance;
  dataDir: string;
  ownerUserId: string;
  diary?: DiaryReadWritePort;
  registry: CallbackAutoDreamRouteDependencies['registry'];
  agentKeyRegistry?: CallbackAutoDreamRouteDependencies['agentKeyRegistry'];
  templateRegistry: TemplateRegistrar;
  dynamicTaskStore: DynamicTaskStore;
  taskRunner: Pick<TaskRunnerV2, 'registerDynamic' | 'unregister'>;
  threadStore: Pick<
    IThreadStore,
    'get' | 'ensureThread' | 'restore' | 'indexForUser' | 'addParticipants' | 'updatePreferredCats' | 'updateSystemKind'
  >;
  messageStore: Pick<IMessageStore, 'append' | 'getById' | 'getByIdempotencyKey' | 'getByThread'>;
  proactiveBroadcaster: ProactiveCanonicalMessageBroadcaster;
  reflectionCueFeed?: ReflectionCueFeed;
  awakenedLeaseMs?: number;
}

export interface BootstrapAutoDreamResult {
  services: AutoDreamServices;
  presentLoopService: PresentLoopService;
  proactiveRelationshipService: ProactiveRelationshipService;
  catLifeSettingsService: CatLifeSettingsService;
  startupProactiveReconciliation: { reconciled: number; failed: number };
  startupLifeReconciliation: { reconciled: number; disabledOrphans: number; failed: number };
  reconcileReflectionCues(catId: string): Promise<void>;
}

export async function bootstrapAutoDream(options: BootstrapAutoDreamOptions): Promise<BootstrapAutoDreamResult> {
  const ownerUserId = options.ownerUserId.trim();
  if (!ownerUserId) throw new Error('ownerUserId is required for auto-dream bootstrap');
  const services = await createAutoDreamServices({
    dataDir: options.dataDir,
    privateUserId: ownerUserId,
    diary: options.diary,
    awakenedLeaseMs: options.awakenedLeaseMs,
  });
  const proactiveRelationshipService = new ProactiveRelationshipService({
    store: services.store,
    messageStore: options.messageStore,
    broadcaster: options.proactiveBroadcaster,
  });
  const startupProactiveReconciliation = await proactiveRelationshipService.reconcilePending(ownerUserId);
  const { reflectionCueFeed } = options;
  const reconcileReflectionCues = async (catId: string) => {
    if (!reflectionCueFeed) return;
    await reconcileReflectionCueFeed(reflectionCueFeed, services.store, ownerUserId, catId).catch((error) => {
      options.app.log.warn({ err: error, catId }, 'Auto-Dream reflection cues remain pending');
    });
  };
  const presentLoopService = new PresentLoopService(
    services.store,
    services.projector,
    ownerUserId,
    proactiveRelationshipService,
    reconcileReflectionCues,
  );
  options.templateRegistry.register(createPresentLoopTemplate({ service: presentLoopService }));
  const catLifeSettingsService = new CatLifeSettingsService({
    store: services.store,
    dynamicTaskStore: options.dynamicTaskStore,
    taskRunner: options.taskRunner,
    templateRegistry: options.templateRegistry,
    threadStore: options.threadStore,
    privateOwnerUserId: ownerUserId,
    resolveCatTarget,
  });
  const startupLifeReconciliation = await catLifeSettingsService.reconcileAll();

  registerAutoDreamRoutes(options.app, {
    store: services.store,
    settingsService: catLifeSettingsService,
    ownerUserId,
  });
  await options.app.register(callbackAutoDreamRoutes, {
    registry: options.registry,
    agentKeyRegistry: options.agentKeyRegistry,
    service: presentLoopService,
    settingsService: catLifeSettingsService,
    store: services.store,
  });
  options.app.addHook('onClose', async () => services.close());

  return {
    services,
    presentLoopService,
    proactiveRelationshipService,
    catLifeSettingsService,
    startupProactiveReconciliation,
    startupLifeReconciliation,
    reconcileReflectionCues,
  };
}

export function resolvePresentLoopLeaseMs(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_AWAKENED_LEASE_MS;
  const parsed = Number(raw);
  const leaseMs = Math.trunc(parsed);
  if (!Number.isFinite(parsed) || leaseMs <= 0) {
    throw new Error('CAT_CAFE_F255_AWAKENED_LEASE_MS must be a positive finite number');
  }
  return leaseMs;
}

export interface ReflectionCueFeed {
  pending(catId: string, signal: AbortSignal): Promise<ReflectionOutputRecord[]>;
  delivered(
    outputId: string,
    catId: string,
    projectionRef: string,
    deliveredAt: string,
    signal: AbortSignal,
  ): Promise<unknown>;
}

/** Auto-Dream imports private ledger entries using its own idempotency key. */
async function reconcileReflectionCueFeed(
  feed: ReflectionCueFeed,
  sink: F255PendingCueSink,
  ownerUserId: string,
  catId: string,
) {
  const signal = AbortSignal.timeout(5_000);
  const pending = await feed.pending(catId, signal);
  const settled = await Promise.allSettled(
    pending.map(async (output) => {
      signal.throwIfAborted();
      if (output.kind !== 'desire_cue' || output.ownerUserId !== ownerUserId || output.catId !== catId)
        throw new Error('Reflection cue scope mismatch');
      const { eventAt: _eventAt, ...sourceRef } = output.sourceRef;
      const { cueId } = await sink.ingestPendingCue({
        outputId: output.outputId,
        ownerUserId,
        catId,
        kind: output.kind,
        normalizedClaim: output.normalizedClaim,
        reason: output.reason,
        sourceRef,
        producer: output.producer,
        createdAt: output.createdAt,
      });
      signal.throwIfAborted();
      await feed.delivered(output.outputId, catId, cueId, new Date().toISOString(), signal);
    }),
  );
  const failed = settled.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
}
