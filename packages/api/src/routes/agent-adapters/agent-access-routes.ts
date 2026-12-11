import { resolve } from 'node:path';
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
const candidateClient = agentAccessDetectionSchema.shape.candidates.element.shape.clientId;
type AdapterDiscovery = Pick<
  ReturnType<typeof createAgentAdapterV2Access>,
  'list' | 'declaration' | 'detectWithBinding' | 'describe'
>;
type AdapterDetection = NonNullable<Awaited<ReturnType<AdapterDiscovery['detectWithBinding']>>>;

/**
 * Detection must stay useful while the first-run setup is still installing bundled adapters.
 * A short wait lets an about-to-settle installation fill the list; after that the response is
 * 'starting' with whatever is already discoverable, and the caller retries.
 */
const STARTUP_READY_BUDGET_MS = 1_000;
/** One hung adapter probe cannot consume the request budget (cold Windows CLIs can be slow). */
const PROBE_TIMEOUT_MS = 2_500;
const DEADLINE_REACHED = Symbol('agent-access-deadline');

type PartialFailureReason = 'timeout' | 'probe_error';
type CandidateRow = AgentAccessDetection['candidates'][number];
type DetectionOutcome =
  | { readonly kind: 'candidate'; readonly row: CandidateRow }
  | { readonly kind: 'skipped' }
  | { readonly kind: 'failed'; readonly reason: PartialFailureReason };

async function withDeadline<T>(pending: Promise<T>, deadlineMs: number): Promise<T | typeof DEADLINE_REACHED> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<typeof DEADLINE_REACHED>((resolve) => {
        timer = setTimeout(() => resolve(DEADLINE_REACHED), deadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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
  ) {
    const ref = sessionImplementationKey(target);
    const dsh = ref === dshDesktopAdapterRef;
    const result = await agentAdaptersV2?.detectWithBinding(target, {
      signal,
      refresh,
      ...(dsh ? { catalog: officialDshClient } : {}),
    });
    if (!result || result.binding.ref !== ref) return;
    const { binding, ...state } = result;
    const description = await agentAdaptersV2?.describe(target, signal);
    const authority = await inventory.readCurrentAuthority(target.pluginId);
    if (!description || !adapterGenerationMatches(authority?.instance, binding)) return;
    if (dsh && !matchesInstalledOfficialSource(authority, officialDshClient)) return;
    return {
      binding,
      instance: authority?.instance,
      row: { id: target.contributionId, label: description.title, state },
    };
  }

  async function readDetection(
    request: FastifyRequest,
    reply: FastifyReply,
    _operator: string,
    input: { refresh?: boolean },
    projectRoot = resolveActiveProjectRoot(),
  ): Promise<AgentAccessDetection & { readiness: AgentAccessReadiness }> {
    const lifetime = requestLifetime(request, reply);
    try {
      // #2382: never hold the whole response for the full setup pass. A short wait covers an
      // about-to-settle installation; afterwards the response is retryable 'starting' with the
      // candidates that are already discoverable, so a slow install cannot hide every adapter.
      lifetime.signal.throwIfAborted();
      const startup =
        waitForInitialPlugins?.(lifetime.signal) ?? (initialPluginsStarting?.() ? ('starting' as const) : 'ready');
      const awaited = typeof startup === 'string' ? startup : await withDeadline(startup, STARTUP_READY_BUDGET_MS);
      const state: AgentAccessReadiness['state'] = awaited === DEADLINE_REACHED ? 'starting' : awaited;
      if (lifetime.signal.aborted) return { readiness: { state: 'starting', action: 'retry' }, candidates: [] };
      const active = (await agentAdaptersV2?.list()) ?? [];
      const candidates: CandidateRow[] = [...readCustomAcp(projectRoot)];
      const probes = await Promise.all(
        active.map(async (listed): Promise<DetectionOutcome> => {
          const target = parsePluginAgentRef(listed.ref);
          if (!target) return { kind: 'skipped' };
          const timeout = AbortSignal.timeout(PROBE_TIMEOUT_MS);
          const signal = AbortSignal.any([lifetime.signal, timeout]);
          let probeError: unknown;
          // Catch here so a late rejection after the deadline can never become unhandled.
          const pending = probeAdapter(target, signal, input.refresh).catch((error: unknown) => {
            probeError = error;
            return undefined;
          });
          const settled = await withDeadline(pending, PROBE_TIMEOUT_MS);
          if (settled === DEADLINE_REACHED) {
            return lifetime.signal.aborted
              ? { kind: 'failed', reason: 'probe_error' }
              : { kind: 'failed', reason: 'timeout' };
          }
          if (probeError !== undefined) {
            // A probe aborted by its own deadline is a timeout, not an arbitrary probe error.
            return { kind: 'failed', reason: timeout.aborted ? 'timeout' : 'probe_error' };
          }
          const probe = settled;
          if (!probe) return { kind: 'skipped' };
          // The instance may have been replaced while its probe ran; the next request retries.
          if (!adapterGenerationMatches(probe.instance, listed)) return { kind: 'skipped' };
          const { status, version, reason, ...metadata } = probe.row.state;
          if (listed.ref === dshDesktopAdapterRef) {
            if (status !== 'ready') return { kind: 'skipped' };
            const desktop = await projectDshDesktop(probe.row.state, probe.binding);
            return desktop ? { kind: 'candidate', row: { ...desktop, ...metadata } } : { kind: 'skipped' };
          }
          const declaration = agentAdaptersV2?.declaration(probe.binding.pluginInstanceId, probe.binding.packageDigest);
          const entry = declaration && agentAdapterEntries(declaration).find(({ id }) => id === target.contributionId);
          // A declaration that cannot name its client is a Host/plugin inconsistency, not a
          // failed detection: skip it instead of reporting a misleading probe warning.
          if (!entry) return { kind: 'skipped' };
          const client = candidateClient.safeParse('clientId' in entry ? entry.clientId : 'acp');
          const carriers = 'carriers' in entry ? entry.carriers : undefined;
          const hasAcp = !carriers || carriers.includes('acp');
          return {
            kind: 'candidate',
            row: {
              id: listed.ref,
              label: probe.row.label,
              clientId: client.success ? client.data : ('acp' as const),
              ...(carriers ? { memberCarriers: carriers } : {}),
              // 'unavailable'/'not-installed' are observations, not probe failures: keep the
              // candidate so the UI can say "not installed" rather than "detection failed".
              installed: status === 'ready' || status === 'login-required',
              models: [],
              ...metadata,
              ...(hasAcp ? { acp: { agentProvider: listed.ref, command: 'plugin-agent', startupArgs: [] } } : {}),
              ...(status === 'login-required'
                ? { readiness: { status: 'login_required' as const, checkedAt: Date.now() } }
                : {}),
            },
          };
        }),
      );
      const partialFailures: { id: string; reason: PartialFailureReason }[] = [];
      probes.forEach((outcome, index) => {
        if (outcome.kind === 'candidate') candidates.push(outcome.row);
        else if (outcome.kind === 'failed') partialFailures.push({ id: active[index].ref, reason: outcome.reason });
      });
      return {
        readiness:
          state === 'ready' ||
          probes.some((outcome, index) => outcome.kind === 'candidate' && bundledAdapterRefs.has(active[index].ref))
            ? { state: 'ready' }
            : { state, action: 'retry' },
        candidates,
        ...(partialFailures.length ? { partialFailures } : {}),
      };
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

  async function projectDshDesktop(state: Omit<AdapterDetection, 'binding'>, binding: AdapterDetection['binding']) {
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
      const probe = await probeAdapter(officialDshClient, lifetime.signal).catch(() => undefined);
      return probe ? await projectDshDesktop(probe.row.state, probe.binding) : undefined;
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
    try {
      const startup = waitForInitialPlugins?.(lifetime.signal) ?? 'ready';
      const awaited = typeof startup === 'string' ? startup : await withDeadline(startup, STARTUP_READY_BUDGET_MS);
      startupState = awaited === DEADLINE_REACHED ? 'starting' : awaited;
      if (lifetime.signal.aborted) {
        return reply.code(503).send({ readiness: { state: 'starting', action: 'retry' }, candidates: [] });
      }
      const probe = await probeAdapter(ref, lifetime.signal, refresh);
      if (probe) {
        const observed = probe.row.state.status !== 'unavailable';
        return reply.code(observed ? 200 : 503).send({
          readiness: observed
            ? { state: 'ready' }
            : startupState === 'ready'
              ? { state: 'unavailable' }
              : { state: startupState, action: 'retry' },
          candidates: [probe.row],
          adapterOrigin: probe.binding,
        });
      }
    } catch {
      request.log.warn({ adapterRef }, 'Agent adapter detection unavailable');
    } finally {
      lifetime.close();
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
