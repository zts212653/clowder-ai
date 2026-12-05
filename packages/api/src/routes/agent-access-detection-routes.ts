import {
  type AgentAccessReadiness,
  agentAccessDetectionSchema,
  agentAccessDetectRequestSchema,
} from '@clowder-ai/agent-contract';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { sessionImplementationKey } from '../domains/cats/services/agents/session-contract/implementation-registry.js';
import { parsePluginAgentRef } from '../domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import type { createAgentAdapterAccess } from '../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import type {
  createOfficialAgyMemberReader,
  createOfficialNativeAdapterDetection,
} from '../domains/plugin/declared/agent-adapter/official-native-adapter-detection.js';
import {
  dshDesktopAdapterRef,
  dshPluginId,
  type OfficialDshAdapter,
} from '../domains/plugin/declared/official-dsh-adapter.js';
import type { PluginInventoryStore } from '../domains/plugin/host-inventory/ports.js';
import type { PluginInstanceRecord } from '../domains/plugin/host-inventory/types.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { discoverNativeRuntimesWithReadiness } from './native-runtimes.js';
import { requestLifetime } from './plugin/plugin-webhook-forwarding-routes.js';
import { pluginAccessError, requirePluginReadAccess } from './plugin-access-guards.js';

type AdapterRef = NonNullable<ReturnType<typeof parsePluginAgentRef>>;
type AdapterObservation = Awaited<ReturnType<ReturnType<typeof createAgentAdapterAccess>['detectRegistered']>>;
type OfficialObservation = Awaited<ReturnType<ReturnType<typeof createOfficialNativeAdapterDetection>>>;

const detectionRequest = agentAccessDetectRequestSchema.extend({
  adapterRef: z.string().max(200).optional(),
});

export function registerAgentAccessDetectionRoutes(
  app: FastifyInstance,
  adapter: OfficialDshAdapter,
  discover = discoverNativeRuntimesWithReadiness,
  adapters?: {
    inventory: Pick<PluginInventoryStore, 'snapshot'>;
    observeOfficial?: ReturnType<typeof createOfficialNativeAdapterDetection>;
    readOfficialAgyMemberAdapter?: ReturnType<typeof createOfficialAgyMemberReader>;
    access: Pick<ReturnType<typeof createAgentAdapterAccess>, 'declaration' | 'detectRegistered'>;
  },
) {
  app.post('/api/agent-access/v1/detect', async (request, reply) => {
    const access = requirePluginReadAccess(request);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsed = detectionRequest.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Agent access detection request' });
    const { refresh, adapterRef } = parsed.data;
    const target = parsePluginAgentRef(adapterRef);
    if (adapterRef !== undefined && !target) return reply.code(400).send({ error: 'Invalid Agent adapter reference' });
    const lifetime = requestLifetime(request, reply);
    const observeDsh = () =>
      adapter.observe(lifetime.signal, refresh).catch(() => {
        request.log.warn('DSH adapter detection unavailable');
        return undefined;
      });
    const observeV2 = async (ref: AdapterRef) =>
      adapters?.access.detectRegistered(ref, lifetime.signal).catch(() => {
        request.log.warn({ ref }, 'Agent adapter detection unavailable');
        return undefined;
      });

    const observeOfficial = async (ref: AdapterRef) =>
      adapters?.observeOfficial?.(ref, lifetime.signal, refresh).catch(() => {
        request.log.warn({ ref }, 'Official Agent adapter inspection unavailable');
        return undefined;
      });
    try {
      return await (target
        ? detectSelected(
            adapterRef === dshDesktopAdapterRef,
            target,
            reply,
            observeDsh,
            async (ref) => (await observeV2(ref)) ?? observeOfficial(ref),
          )
        : detectForMembers(
            discover(resolveActiveProjectRoot(), refresh).catch(() => {
              request.log.warn('Native runtime detection unavailable');
              return undefined;
            }),
            observeDsh(),
            adapters?.inventory.snapshot({ currentOnly: true }),
            observeV2,
            observeOfficial,
          ));
    } finally {
      lifetime.close();
    }
  });

  async function detectForMembers(
    nativeDiscovery: Promise<Awaited<ReturnType<typeof discover>> | undefined>,
    dshDiscovery: Promise<Awaited<ReturnType<OfficialDshAdapter['observe']>> | undefined>,
    inventory: ReturnType<PluginInventoryStore['snapshot']> | undefined,
    observeV2: (ref: AdapterRef) => Promise<AdapterObservation>,
    observeOfficial: (ref: AdapterRef) => Promise<OfficialObservation>,
  ) {
    const [native, observed, snapshot, agy] = await Promise.all([
      nativeDiscovery,
      dshDiscovery,
      inventory,
      adapters?.readOfficialAgyMemberAdapter?.(),
    ]);
    const agyObservation = agy && (await observeOfficial(agy));
    const agyCurrent =
      agy &&
      agyObservation &&
      agyObservation.binding.pluginInstanceId === agy.binding.pluginInstanceId &&
      agyObservation.binding.packageDigest === agy.binding.packageDigest &&
      agyObservation.binding.lifecycleRevision === agy.binding.lifecycleRevision;

    const ownsDesktop = observed?.ownsDesktop ?? (await adapter.ownsDesktop());
    const nativeCandidates = (native?.runtimes ?? []).filter(
      (item) => !ownsDesktop || !('dshDesktop' in item && item.dshDesktop),
    );
    const refs = adapters && snapshot ? registeredRefs(adapters.access, snapshot.instances) : [];
    const probes: { id: string; result: AdapterObservation | OfficialObservation }[] = await Promise.all(
      refs.map(async (ref) => ({ id: sessionImplementationKey(ref), result: await observeV2(ref) })),
    );
    if (agy && agyCurrent) probes.push({ id: agy.ref, result: agyObservation });
    if (!ownsDesktop) {
      const dshCli = await observeOfficial({ pluginId: dshPluginId, contributionId: 'dsh' });
      if (dshCli) probes.push({ id: dshDesktopAdapterRef, result: dshCli });
    }
    const partialFailures: { id: string }[] = ownsDesktop && !observed?.candidate ? [{ id: dshDesktopAdapterRef }] : [];
    const adapterCandidates = probes.flatMap(({ id, result }) => {
      const row = result?.candidates[0];
      if (!row || row.state.status === 'unavailable') {
        partialFailures.push({ id });
        return [];
      }
      return [
        {
          id,
          label: id === agy?.ref ? agy.name : row.label,
          ...(id === agy?.ref ? { agyCarriers: agy.agyCarriers } : {}),
          clientId: 'acp',
          installed: row.state.status !== 'not-installed',
          models: [],
          acp: { agentProvider: id, command: 'plugin-agent', startupArgs: [] },
          ...(row.state.status === 'login-required'
            ? { readiness: { status: 'login_required', checkedAt: Date.now() } }
            : {}),
        },
      ];
    });
    const candidates = [
      ...nativeCandidates,
      ...(observed?.candidate ? [observed.candidate] : []),
      ...adapterCandidates,
    ];
    const readiness: AgentAccessReadiness =
      native || candidates.length ? { state: 'ready' } : { state: 'failed', action: 'retry' };
    return {
      readiness,
      ...agentAccessDetectionSchema.parse({ candidates, ...(partialFailures.length ? { partialFailures } : {}) }),
    };
  }
}

async function detectSelected(
  isDshDesktop: boolean,
  target: AdapterRef,
  reply: FastifyReply,
  observeDsh: () => Promise<Awaited<ReturnType<OfficialDshAdapter['observe']>> | undefined>,
  observe: (ref: AdapterRef) => Promise<AdapterObservation | OfficialObservation>,
) {
  if (isDshDesktop) {
    const observed = await observeDsh();
    if (observed?.candidate) {
      return {
        readiness: { state: 'ready' },
        candidates: observed.detection.candidates,
        adapterOrigin: observed.binding,
      };
    }
    if (observed?.ownsDesktop) return reply.code(503).send({ readiness: { state: 'unavailable' }, candidates: [] });
  }
  const observed = await observe(target);
  const ready = observed?.candidates.some(({ state }) => state.status !== 'unavailable');
  return reply.code(ready ? 200 : 503).send({
    readiness: { state: ready ? 'ready' : 'unavailable' },
    candidates: observed?.candidates ?? [],
    ...(observed ? { adapterOrigin: observed.binding } : {}),
  });
}

function registeredRefs(
  access: Pick<ReturnType<typeof createAgentAdapterAccess>, 'declaration'>,
  instances: readonly PluginInstanceRecord[],
) {
  return instances.flatMap((instance) => {
    if (
      instance.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.runtimeState !== 'healthy'
    )
      return [];
    const declaration = access.declaration(instance.pluginInstanceId, instance.packageDigest);
    return declaration ? [{ pluginId: instance.pluginId, contributionId: declaration.id }] : [];
  });
}
