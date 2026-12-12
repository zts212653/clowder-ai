import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  type AgentAccessDetection,
  type AgentAccessReadiness,
  agentAccessClientDirectorySchema,
  agentAccessDetectionSchema,
  agentAccessDetectRequestSchema,
  agentAdapterEntries,
} from '@clowder-ai/agent-contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { sessionImplementationKey } from '../../domains/cats/services/agents/session-contract/implementation-registry.js';
import { parsePluginAgentRef } from '../../domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../domains/plugin/bundled-plugin-definitions.js';
import type { createAgentAdapterV2Access } from '../../domains/plugin/declared/agent-adapter/agent-adapter-access.js';
import {
  dshDesktopAdapterRef,
  matchesOfficialAgentCatalog,
  officialDshClient,
} from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import type { InventoryAuthority, PluginInventoryStore } from '../../domains/plugin/host-inventory/ports.js';
import type { PluginInstanceRecord } from '../../domains/plugin/host-inventory/types.js';
import type { createInitialPluginWaiter } from '../../domains/plugin/manager/initial-plugin-installation.js';
import { resolveActiveProjectRoot } from '../../utils/active-project-root.js';
import { findDshAdapterDesktop } from '../../utils/dsh-desktop-launch.js';
import { requestLifetime } from '../plugin/plugin-webhook-forwarding-routes.js';
import { pluginAccessError, requirePluginReadAccess } from '../plugin-access-guards.js';
import { readRegisteredAcpCandidates } from './registered-acp-discovery.js';

const bundledClientDirectory = agentAccessClientDirectorySchema.parse({
  clients: [
    ...new Map(
      BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
        producer.adapterDeclaration.adapters.map(({ clientId, carriers, implicitBinding }) => {
          const [carrier] = carriers;
          const label =
            implicitBinding === false && carriers.length === 1 && carrier === clientId
              ? `${carrier.toUpperCase()} Client`
              : manifest.name;
          return [clientId, { id: clientId, label }] as const;
        }),
      ),
    ).values(),
  ],
});

const detectionRequestSchema = agentAccessDetectRequestSchema.extend({ adapterRef: z.string().max(200).optional() });
const bundledAdapterRefs = new Set(
  BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
    producer.adapterDeclaration.adapters.map(({ id }) =>
      sessionImplementationKey({ pluginId: manifest.pluginId, contributionId: id }),
    ),
  ),
);
const bundledClientIds = new Map(
  BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
    producer.adapterDeclaration.adapters.flatMap((entry) =>
      'clientId' in entry
        ? ([
            [sessionImplementationKey({ pluginId: manifest.pluginId, contributionId: entry.id }), entry.clientId],
          ] as const)
        : [],
    ),
  ),
);
const candidateClient = agentAccessDetectionSchema.shape.candidates.element.shape.clientId;
type AdapterDiscovery = Pick<
  ReturnType<typeof createAgentAdapterV2Access>,
  'list' | 'declaration' | 'detectWithBinding' | 'describe'
>;
type AdapterDetection = NonNullable<Awaited<ReturnType<AdapterDiscovery['detectWithBinding']>>>;
type AdapterState = Omit<AdapterDetection, 'binding'>;
type ProbeOutcome =
  | 'ready'
  | 'not_installed'
  | 'login_required'
  | 'requires_setup'
  | 'timeout'
  | 'probe_error'
  | 'excluded';
type DshDesktopCandidate = {
  id: string;
  label: string;
  clientId: 'acp';
  installed: true;
  command: string;
  dshDesktop: true;
  dshSetupSupported: true;
  models: string[];
  acp: { command: string; startupArgs: string[]; transport: 'stdio'; agentProvider: string };
};
type AdapterProbeResult =
  | {
      kind: 'candidate';
      binding: AdapterDetection['binding'];
      instance: PluginInstanceRecord | undefined;
      row: { id: string; label: string; state: AdapterState };
      dshDesktop?: DshDesktopCandidate;
    }
  | { kind: 'excluded' }
  | { kind: 'failed'; reason: 'timeout' | 'probe_error' };

function probeOutcome(state: AdapterState): ProbeOutcome {
  if (state.status === 'not-installed') return 'not_installed';
  if (state.status === 'login-required') return 'login_required';
  if (state.requiresSetup === true) return 'requires_setup';
  if (state.status === 'ready') return 'ready';
  return 'probe_error';
}

function probeFailure(error: unknown): 'timeout' | 'probe_error' {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  const message = error instanceof Error ? error.message : '';
  return name === 'TimeoutError' || /timed out/i.test(message) ? 'timeout' : 'probe_error';
}

function isAbortError(error: unknown) {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError');
}

type AdapterListEntry = Awaited<ReturnType<AdapterDiscovery['list']>>[number];
function allBundledAdaptersActive(active: readonly Pick<AdapterListEntry, 'ref'>[]) {
  if (bundledAdapterRefs.size === 0) return false;
  const refs = new Set(active.map(({ ref }) => ref));
  for (const ref of bundledAdapterRefs) if (!refs.has(ref)) return false;
  return true;
}

function adapterGenerationMatches(instance: PluginInstanceRecord | undefined, binding: AdapterDetection['binding']) {
  return (
    instance?.lifecycleState === 'installed' &&
    instance.activationState === 'enabled' &&
    instance.runtimeState === 'healthy' &&
    instance.pluginInstanceId === binding.pluginInstanceId &&
    instance.packageDigest === binding.packageDigest &&
    instance.lifecycleRevision === binding.lifecycleRevision
  );
}

export function registerAgentAccessRoutes(
  app: FastifyInstance,
  {
    inventory,
    agentAdaptersV2,
    readCustomAcp = readRegisteredAcpCandidates,
    findDshDesktop = findDshAdapterDesktop,
    waitForInitialPlugins,
    initialPluginsStarting,
  }: {
    inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>;
    readCustomAcp?: typeof readRegisteredAcpCandidates;
    agentAdaptersV2?: AdapterDiscovery;
    findDshDesktop?: typeof findDshAdapterDesktop;
    waitForInitialPlugins?: ReturnType<typeof createInitialPluginWaiter>;
    initialPluginsStarting?: () => boolean;
  },
) {
  app.get('/api/agent-access/v1/clients', async (request, reply) => {
    const access = requirePluginReadAccess(request);
    if ('error' in access) return pluginAccessError(reply, access);
    return {
      readiness: { state: 'ready' },
      ...bundledClientDirectory,
      windowsPluginOnlyRouting: process.platform === 'win32',
    };
  });

  app.post('/api/agent-access/v1/detect', async (request, reply) => {
    const access = requirePluginReadAccess(request);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsed = detectionRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Agent access detection request' });
    const { adapterRef, refresh } = parsed.data;
    return adapterRef === undefined
      ? readDetection(request, reply, access.operator, parsed.data)
      : detectSelectedAdapter(request, reply, adapterRef, refresh);
  });

  function matchesInstalledOfficialSource(
    authority: InventoryAuthority | undefined,
    client: Pick<typeof officialDshClient, 'pluginId' | 'catalogId' | 'packageName'>,
  ) {
    const instance = authority?.instance;
    const packageRecord = authority?.packageRecord;
    return (
      instance?.lifecycleState === 'installed' &&
      instance.pluginId === client.pluginId &&
      packageRecord?.packageDigest === instance.packageDigest &&
      packageRecord.packageState === 'installed' &&
      matchesOfficialAgentCatalog(client, packageRecord.provenance)
    );
  }

  async function probeAdapter(
    target: { pluginId: string; contributionId: string },
    signal: AbortSignal,
    refresh?: boolean,
    request?: FastifyRequest,
  ): Promise<AdapterProbeResult> {
    const ref = sessionImplementationKey(target);
    const startedAt = performance.now();
    let outcome: ProbeOutcome = 'probe_error';
    try {
      const dsh = ref === dshDesktopAdapterRef;
      const result = await agentAdaptersV2?.detectWithBinding(target, {
        signal,
        refresh,
        ...(dsh ? { catalog: officialDshClient } : {}),
      });
      if (!result || result.binding.ref !== ref) {
        outcome = 'excluded';
        return { kind: 'excluded' };
      }
      const { binding, ...state } = result;
      const description = await agentAdaptersV2?.describe(target, signal);
      const authority = await inventory.readCurrentAuthority(target.pluginId);
      if (!description || !adapterGenerationMatches(authority?.instance, binding)) {
        outcome = 'excluded';
        return { kind: 'excluded' };
      }
      if (dsh && !matchesInstalledOfficialSource(authority, officialDshClient)) {
        outcome = 'excluded';
        return { kind: 'excluded' };
      }
      if (state.status === 'unavailable') {
        outcome = 'probe_error';
        return { kind: 'failed', reason: 'probe_error' };
      }
      outcome = probeOutcome(state);
      return {
        kind: 'candidate',
        binding,
        instance: authority?.instance,
        row: { id: target.contributionId, label: description.title, state },
      };
    } catch (error) {
      const reason = probeFailure(error);
      outcome = reason;
      return { kind: 'failed', reason };
    } finally {
      request?.log.info(
        {
          event: 'agent-adapter-probe',
          adapterRef: ref,
          adapterId: target.contributionId,
          clientId: bundledClientIds.get(ref) ?? 'unknown',
          durationMs: Math.round(performance.now() - startedAt),
          outcome,
        },
        'agent-adapter-probe',
      );
    }
  }

  async function readDetection(
    request: FastifyRequest,
    reply: FastifyReply,
    _operator: string,
    input: { refresh?: boolean },
    projectRoot = resolveActiveProjectRoot(),
  ): Promise<AgentAccessDetection & { readiness: AgentAccessReadiness }> {
    const startedAt = performance.now();
    const lifetime = requestLifetime(request, reply);
    const logSummary = (summary: {
      totalCount: number;
      readyCount: number;
      failureCount: number;
      candidateCount: number;
      readinessState: AgentAccessReadiness['state'];
    }) =>
      request.log.info(
        {
          event: 'agent-adapter-probe-summary',
          totalDurationMs: Math.round(performance.now() - startedAt),
          ...summary,
        },
        'agent-adapter-probe-summary',
      );
    try {
      // Evaluate the already-active adapters first: unrelated initial plugins must not
      // hide the built-in agent adapters behind a multi-second startup wait.
      let active = (await agentAdaptersV2?.list()) ?? [];
      const startupDeadline = performance.now() + 500;
      while (initialPluginsStarting?.() && active.length === 0 && performance.now() < startupDeadline) {
        try {
          await delay(50, undefined, { signal: lifetime.signal });
        } catch (error) {
          if (!lifetime.signal.aborted) throw error;
          break;
        }
        active = (await agentAdaptersV2?.list()) ?? [];
      }
      if (lifetime.signal.aborted) {
        logSummary({
          totalCount: active.length,
          readyCount: 0,
          failureCount: 0,
          candidateCount: 0,
          readinessState: 'starting',
        });
        return { readiness: { state: 'starting', action: 'retry' }, candidates: [] };
      }
      let state: AgentAccessReadiness['state'];
      if (initialPluginsStarting?.()) {
        state = 'starting';
      } else {
        const startup = waitForInitialPlugins?.(lifetime.signal) ?? 'ready';
        state = typeof startup === 'string' ? startup : await startup;
      }
      if (lifetime.signal.aborted) {
        logSummary({
          totalCount: active.length,
          readyCount: 0,
          failureCount: 0,
          candidateCount: 0,
          readinessState: 'starting',
        });
        return { readiness: { state: 'starting', action: 'retry' }, candidates: [] };
      }
      active = (await agentAdaptersV2?.list()) ?? [];
      const candidates = [...readCustomAcp(projectRoot)];
      const probes = await Promise.all(
        active.map(async (listed) => {
          const target = parsePluginAgentRef(listed.ref);
          if (!target) return { kind: 'excluded' } as const;
          const probe = await probeAdapter(target, lifetime.signal, input.refresh, request);
          if (probe.kind !== 'candidate' || listed.ref !== dshDesktopAdapterRef || probe.row.state.status !== 'ready')
            return probe;
          return { ...probe, dshDesktop: await projectDshDesktop(probe.row.state, probe.binding) };
        }),
      );
      const partialFailures: { id: string }[] = [];
      let readyCount = 0;
      let failureCount = 0;
      for (const [index, probe] of probes.entries()) {
        const listed = active[index];
        if (probe.kind === 'excluded') continue;
        if (probe.kind === 'failed') {
          partialFailures.push({ id: listed.ref });
          failureCount++;
          continue;
        }
        if (!adapterGenerationMatches(probe.instance, listed)) continue;
        const { status, ...metadata } = probe.row.state;
        delete (metadata as { version?: unknown }).version;
        delete (metadata as { reason?: unknown }).reason;
        if (listed.ref === dshDesktopAdapterRef && status === 'ready') {
          if (!probe.dshDesktop) {
            partialFailures.push({ id: listed.ref });
            failureCount++;
            continue;
          }
          candidates.push({ ...probe.dshDesktop, ...metadata });
          readyCount++;
          continue;
        }
        const declaration = agentAdaptersV2?.declaration(probe.binding.pluginInstanceId, probe.binding.packageDigest);
        const entry = declaration && agentAdapterEntries(declaration).find(({ id }) => id === probe.row.id);
        if (!entry) continue;
        const client = candidateClient.safeParse('clientId' in entry ? entry.clientId : 'acp');
        const carriers = 'carriers' in entry ? entry.carriers : undefined;
        const hasAcp = !carriers || carriers.includes('acp');
        candidates.push({
          id: listed.ref,
          label: probe.row.label,
          clientId: client.success ? client.data : ('acp' as const),
          ...(carriers ? { memberCarriers: carriers } : {}),
          installed: status !== 'not-installed',
          models: [],
          ...metadata,
          ...(hasAcp ? { acp: { agentProvider: listed.ref, command: 'plugin-agent', startupArgs: [] } } : {}),
          ...(status === 'login-required'
            ? { readiness: { status: 'login_required' as const, checkedAt: Date.now() } }
            : {}),
        });
        if (status === 'ready') readyCount++;
      }
      const readiness: AgentAccessReadiness =
        state === 'ready' || allBundledAdaptersActive(active) ? { state: 'ready' } : { state, action: 'retry' };
      logSummary({
        totalCount: active.length,
        readyCount,
        failureCount,
        candidateCount: candidates.length,
        readinessState: readiness.state,
      });
      return {
        readiness,
        candidates,
        ...(partialFailures.length ? { partialFailures } : {}),
      };
    } catch (error) {
      if (lifetime.signal.aborted || isAbortError(error)) {
        logSummary({
          totalCount: 0,
          readyCount: 0,
          failureCount: 0,
          candidateCount: 0,
          readinessState: 'starting',
        });
        return { readiness: { state: 'starting', action: 'retry' }, candidates: [] };
      }
      throw error;
    } finally {
      lifetime.close();
    }
  }

  async function readDshConnectionGeneration() {
    const binding = (await agentAdaptersV2?.list())?.find(({ ref }) => ref === dshDesktopAdapterRef);
    if (!binding) return;
    const authority = await inventory.readCurrentAuthority(officialDshClient.pluginId);
    if (
      !adapterGenerationMatches(authority?.instance, binding) ||
      !matchesInstalledOfficialSource(authority, officialDshClient)
    )
      return;
    return [binding.pluginInstanceId, binding.packageDigest, binding.lifecycleRevision].join(':');
  }

  async function dshDesktopOnboardingOwned(command?: string) {
    if (!agentAdaptersV2) return false;
    const authority = await inventory.readCurrentAuthority(officialDshClient.pluginId);
    if (!matchesInstalledOfficialSource(authority, officialDshClient)) return false;
    const desktop = await findDshDesktop().catch(() => undefined);
    if (!desktop?.command || desktop.state.status !== 'ready') return false;
    return command === undefined || resolve(command) === resolve(desktop.command);
  }

  async function projectDshDesktop(
    state: Omit<AdapterDetection, 'binding'>,
    binding: AdapterDetection['binding'],
  ): Promise<DshDesktopCandidate | undefined> {
    if (state.status !== 'ready') return;
    const desktop = await findDshDesktop().catch(() => undefined);
    if (!desktop?.command || desktop.state.status !== 'ready') return;
    const authority = await inventory.readCurrentAuthority(officialDshClient.pluginId);
    if (
      !adapterGenerationMatches(authority?.instance, binding) ||
      !matchesInstalledOfficialSource(authority, officialDshClient)
    )
      return;
    return {
      id: dshDesktopAdapterRef,
      label: 'DSH Desktop (Agent Adapter)',
      clientId: 'acp' as const,
      installed: true,
      command: desktop.command,
      dshDesktop: true as const,
      dshSetupSupported: true as const,
      models: [],
      acp: {
        command: desktop.command,
        startupArgs: desktop.startupArgs,
        transport: 'stdio' as const,
        agentProvider: dshDesktopAdapterRef,
      },
    };
  }

  async function readDshAdapterDesktop(request: FastifyRequest, reply: FastifyReply, ref: string) {
    if (ref !== dshDesktopAdapterRef || !agentAdaptersV2) return;
    const lifetime = requestLifetime(request, reply);
    try {
      const probe = await probeAdapter(officialDshClient, lifetime.signal, undefined, request).catch(() => undefined);
      return probe?.kind === 'candidate' ? await projectDshDesktop(probe.row.state, probe.binding) : undefined;
    } finally {
      lifetime.close();
    }
  }

  async function detectSelectedAdapter(
    request: FastifyRequest,
    reply: FastifyReply,
    adapterRef: string,
    refresh: boolean | undefined,
  ) {
    const ref = parsePluginAgentRef(adapterRef);
    if (!ref) return reply.code(400).send({ error: 'Invalid Agent adapter reference' });
    const lifetime = requestLifetime(request, reply);
    let startupState: AgentAccessReadiness['state'] = 'ready';
    let aborted = false;
    try {
      const active = (await agentAdaptersV2?.list()) ?? [];
      if (initialPluginsStarting?.()) {
        const targetRef = sessionImplementationKey(ref);
        if (!active.some((listed) => listed.ref === targetRef)) {
          try {
            const startup = waitForInitialPlugins?.(lifetime.signal) ?? 'starting';
            startupState = typeof startup === 'string' ? startup : await startup;
          } catch (error) {
            if (!lifetime.signal.aborted && !isAbortError(error)) throw error;
            return reply.code(503).send({
              readiness: { state: 'starting', action: 'retry' },
              candidates: [],
            });
          }
        }
      } else {
        const startup = waitForInitialPlugins?.(lifetime.signal) ?? 'ready';
        startupState = typeof startup === 'string' ? startup : await startup;
      }
      if (lifetime.signal.aborted) {
        return reply.code(503).send({ readiness: { state: 'starting', action: 'retry' }, candidates: [] });
      }
      const probe = await probeAdapter(ref, lifetime.signal, refresh, request);
      if (probe.kind === 'candidate') {
        return reply.code(200).send({
          readiness: { state: 'ready' },
          candidates: [probe.row],
          adapterOrigin: probe.binding,
        });
      }
    } catch {
      request.log.warn({ adapterRef }, 'Agent adapter detection unavailable');
    } finally {
      aborted = lifetime.signal.aborted;
      lifetime.close();
    }
    if (aborted) {
      return reply.code(503).send({ readiness: { state: 'starting', action: 'retry' }, candidates: [] });
    }
    return reply.code(503).send({
      readiness: startupState === 'ready' ? { state: 'unavailable' } : { state: startupState, action: 'retry' },
      candidates: [],
    });
  }

  async function readLegacyNativeRuntimes(
    projectRoot: string,
    refresh: boolean,
    request: FastifyRequest,
    reply: FastifyReply,
    operator: string,
  ) {
    const detected = await readDetection(request, reply, operator, { refresh }, projectRoot);
    return { runtimes: detected.candidates, authenticationStatus: 'local_checked' };
  }

  return {
    readLegacyNativeRuntimes,
    readDetection,
    readDshAdapterDesktop,
    dshDesktopOnboardingOwned,
    readDshConnectionGeneration,
  };
}
