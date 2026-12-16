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
import type { DshConnectionGenerationDetail } from './dsh-connection-generation.js';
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
const bundledClientIds = new Map(
  BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
    producer.adapterDeclaration.adapters.map(
      ({ id, clientId }) =>
        [sessionImplementationKey({ pluginId: manifest.pluginId, contributionId: id }), clientId] as const,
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
 * One hung adapter probe cannot consume the request budget (cold Windows CLIs can be slow).
 * The previous 2.5s budget sat only ~49ms above an idle cold detection on Windows, so an
 * event-loop stall longer than the margin timed out every probe at once. Keep a wider bound.
 */
const PROBE_TIMEOUT_MS = 6_000;
/** Reuse a just-completed probe across setup retries while the adapter generation is unchanged. */
const PROBE_CACHE_TTL_MS = 5_000;
const DEADLINE_REACHED = Symbol('agent-access-deadline');

type PartialFailureReason = 'timeout' | 'probe_error';
type CandidateRow = AgentAccessDetection['candidates'][number];
type ProbeOutcome =
  | PartialFailureReason
  | 'ready'
  | 'not_installed'
  | 'login_required'
  | 'requires_setup'
  | 'unavailable'
  | 'launch_unavailable'
  | 'excluded';

function probeOutcome(state: Omit<AdapterDetection, 'binding'>): ProbeOutcome {
  if (state.status === 'not-installed') return 'not_installed';
  if (state.status === 'login-required') return 'login_required';
  if (state.requiresSetup === true) return 'requires_setup';
  if (state.status === 'unavailable' && state.reason === 'native_executable_unavailable') return 'launch_unavailable';
  if (state.status === 'unavailable' && state.reason === 'native_probe_timeout') return 'timeout';
  return state.status === 'ready' ? 'ready' : 'unavailable';
}

function probeFailure(error: unknown): PartialFailureReason {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : '';
  const message = error instanceof Error ? error.message : '';
  return name === 'TimeoutError' || /timed out/i.test(message) ? 'timeout' : 'probe_error';
}

// Log one observation per caller, including cache hits, without forwarding native errors or configuration.
function logProbe(request: FastifyRequest, ref: string, startedAt: number, outcome: ProbeOutcome) {
  request.log.info(
    {
      event: 'agent-adapter-probe',
      adapterRef: ref,
      adapterId: parsePluginAgentRef(ref)?.contributionId ?? 'unknown',
      clientId: bundledClientIds.get(ref) ?? 'unknown',
      durationMs: Math.round(performance.now() - startedAt),
      outcome,
    },
    'agent-adapter probe completed',
  );
}

/** Stable client identity a plugin used to split one client across transport carriers. */
type CandidateGroup = { readonly pluginId: string; readonly clientId: CandidateRow['clientId'] };
type DetectionOutcome =
  | {
      readonly kind: 'candidate';
      readonly row: CandidateRow;
      readonly group?: CandidateGroup;
      readonly diagnostic: ProbeOutcome;
    }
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

/** Let one request leave even when a deduplicated probe is still running for another request. */
function raceAbort<T>(pending: Promise<T>, signal: AbortSignal): Promise<T | typeof DEADLINE_REACHED> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      resolve(DEADLINE_REACHED);
      return;
    }
    const onAbort = () => resolve(DEADLINE_REACHED);
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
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

function isAbortError(error: unknown) {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'AbortError');
}

type AdapterListEntry = Awaited<ReturnType<AdapterDiscovery['list']>>[number];
function allBundledAdaptersActive(active: readonly Pick<AdapterListEntry, 'ref'>[]) {
  if (bundledClientIds.size === 0) return false;
  const refs = new Set(active.map(({ ref }) => ref));
  for (const ref of bundledClientIds.keys()) if (!refs.has(ref)) return false;
  return true;
}

/** A usable carrier represents its whole client; setup is reported only when no carrier is usable. */
function candidateRank(row: CandidateRow): number {
  if (row.installed === true && row.readiness?.status !== 'login_required') return 0;
  if (row.installed === true) return 1;
  return 2;
}

/**
 * One plugin can publish several adapter contributions for the same client, one
 * per transport carrier. Fold them into one client row and let the most usable
 * carrier speak for it; `memberCarriers` preserves every transport the UI may
 * offer. No plugin, vendor or carrier is named here.
 */
function aggregateCandidateGroups(
  candidates: readonly CandidateRow[],
  groups: ReadonlyMap<CandidateRow, CandidateGroup>,
): CandidateRow[] {
  const slots: { rows: CandidateRow[] }[] = [];
  const slotByKey = new Map<string, { rows: CandidateRow[] }>();
  for (const row of candidates) {
    const group = groups.get(row);
    if (!group) {
      slots.push({ rows: [row] });
      continue;
    }
    const key = `${group.pluginId}\u0000${group.clientId}`;
    const existing = slotByKey.get(key);
    if (existing) existing.rows.push(row);
    else {
      const slot = { rows: [row] };
      slotByKey.set(key, slot);
      slots.push(slot);
    }
  }
  return slots.map(({ rows }) => {
    if (rows.length === 1) return rows[0];
    const preferred = [...rows].sort((left, right) => candidateRank(left) - candidateRank(right))[0];
    // Retain the declaration refs for matching, but never offer an unverified sibling.
    const installed = rows.filter((row) => row.installed);
    const carriers = [...new Set(installed.flatMap((row) => row.memberCarriers ?? []))];
    const supported = [...new Set(installed.flatMap((row) => row.supportedCarriers ?? []))];
    const carrierRefs = Object.fromEntries(
      rows.flatMap((row) => (row.memberCarriers ?? []).map((carrier) => [carrier, row.id])),
    );
    if (!installed.length) {
      return {
        ...preferred,
        carrierRefs,
        memberCarriers: undefined,
        defaultCarrier: undefined,
        supportedCarriers: undefined,
        ...(preferred.capabilities ? { capabilities: { ...preferred.capabilities, carriers: [] } } : {}),
      };
    }
    return {
      ...preferred,
      carrierRefs,
      ...(carriers.length === 0 ? {} : { memberCarriers: carriers as NonNullable<CandidateRow['memberCarriers']> }),
      ...(supported.length === 0
        ? {}
        : { supportedCarriers: supported as NonNullable<CandidateRow['supportedCarriers']> }),
    };
  });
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
    probeTimeoutMs = PROBE_TIMEOUT_MS,
  }: {
    inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>;
    readCustomAcp?: typeof readRegisteredAcpCandidates;
    agentAdaptersV2?: AdapterDiscovery;
    findDshDesktop?: typeof findDshAdapterDesktop;
    waitForInitialPlugins?: ReturnType<typeof createInitialPluginWaiter>;
    initialPluginsStarting?: () => boolean;
    probeTimeoutMs?: number;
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

  type ProbeResult = NonNullable<Awaited<ReturnType<typeof probeAdapter>>>;
  type ProbeAttempt =
    | { readonly ok: true; readonly probe: ProbeResult | undefined }
    | { readonly ok: false; readonly timedOut: boolean };

  const probeCache = new Map<string, { at: number; probe: ProbeResult }>();
  const probeInflight = new Map<string, Promise<ProbeAttempt>>();
  function probeKey(listed: AdapterDetection['binding']) {
    return [listed.ref, listed.pluginInstanceId, listed.packageDigest, listed.lifecycleRevision].join(':');
  }

  /**
   * Deduplicate concurrent probes for the same adapter generation and briefly reuse a completed
   * probe. Setup retries and refresh bursts otherwise launch the same cold Windows CLI again while
   * the API event loop is already recovering from a stall.
   */
  function probeAdapterShared(
    target: { pluginId: string; contributionId: string },
    listed: AdapterDetection['binding'],
    refresh?: boolean,
  ): Promise<ProbeAttempt> {
    const key = probeKey(listed);
    if (!refresh) {
      const cached = probeCache.get(key);
      if (cached && Date.now() - cached.at < PROBE_CACHE_TTL_MS)
        return Promise.resolve({ ok: true, probe: cached.probe });
      const inflight = probeInflight.get(key);
      if (inflight) return inflight;
    }
    const timeout = AbortSignal.timeout(probeTimeoutMs);
    // The shared promise must settle even if a plugin ignores its abort signal; otherwise a
    // permanently hung probe would stay in flight and poison every later retry for this generation.
    const attempt = withDeadline(probeAdapter(target, timeout, refresh), probeTimeoutMs).then(
      (probe): ProbeAttempt => {
        if (probe === DEADLINE_REACHED) return { ok: false, timedOut: true };
        if (probe) probeCache.set(key, { at: Date.now(), probe });
        return { ok: true, probe };
      },
      (error): ProbeAttempt => ({ ok: false, timedOut: timeout.aborted || probeFailure(error) === 'timeout' }),
    );
    const shared = attempt.finally(() => {
      if (probeInflight.get(key) === shared) probeInflight.delete(key);
    });
    probeInflight.set(key, shared);
    void shared.catch(() => undefined);
    return shared;
  }

  async function detectListedAdapter(
    listed: AdapterDetection['binding'],
    signal: AbortSignal,
    refresh?: boolean,
  ): Promise<DetectionOutcome> {
    const target = parsePluginAgentRef(listed.ref);
    if (!target) return { kind: 'skipped' };
    // Shared probes own their deadline and are deduplicated across concurrent setup retries.
    // The request lifetime is raced separately so a disconnected caller can still leave.
    const settled = await withDeadline(raceAbort(probeAdapterShared(target, listed, refresh), signal), probeTimeoutMs);
    if (settled === DEADLINE_REACHED) {
      return signal.aborted ? { kind: 'failed', reason: 'probe_error' } : { kind: 'failed', reason: 'timeout' };
    }
    if (!settled.ok) return { kind: 'failed', reason: settled.timedOut ? 'timeout' : 'probe_error' };
    const probe = settled.probe;
    if (!probe) return { kind: 'skipped' };
    // The instance may have been replaced while its probe ran; the next request retries.
    if (!adapterGenerationMatches(probe.instance, listed)) return { kind: 'skipped' };
    const { status, version, reason, ...metadata } = probe.row.state;
    if (listed.ref === dshDesktopAdapterRef) {
      if (status !== 'ready') return { kind: 'skipped' };
      const desktop = await projectDshDesktop(probe.row.state, probe.binding, refresh);
      return desktop
        ? {
            kind: 'candidate',
            row: { ...desktop, ...metadata },
            diagnostic: probeOutcome(probe.row.state),
            group: { pluginId: target.pluginId, clientId: desktop.clientId },
          }
        : { kind: 'skipped' };
    }
    const declaration = agentAdaptersV2?.declaration(probe.binding.pluginInstanceId, probe.binding.packageDigest);
    const entry = declaration && agentAdapterEntries(declaration).find(({ id }) => id === target.contributionId);
    // A declaration that cannot name its client is a Host/plugin inconsistency, not a
    // failed detection: skip it instead of reporting a misleading probe warning.
    if (!entry) return { kind: 'skipped' };
    const client = candidateClient.safeParse('clientId' in entry ? entry.clientId : 'acp');
    const carriers = 'carriers' in entry ? entry.carriers : undefined;
    const hasAcp = !carriers || carriers.includes('acp');
    const plan = 'launchPlan' in entry ? entry.launchPlan?.find(({ action }) => action === 'detect') : undefined;
    const detection = plan?.executable;
    const command =
      detection?.source === 'path'
        ? detection.command
        : detection?.source === 'packageNode'
          ? detection.nativeInput?.command
          : undefined;
    // Display only public command names and a literal version check, never helper paths or arbitrary arguments.
    const versionCheck = detection?.source === 'path' && plan?.args?.length === 1 && plan.args[0] === '--version';
    const probeCommand =
      command && /^[a-z0-9][a-z0-9._-]{0,99}$/i.test(command)
        ? command + (versionCheck ? ' --version' : '')
        : undefined;
    // A copyable login command is projected only for the standard login reason and only when
    // the installed declaration still names the exact bundled client on both public fields.
    // Plugin arguments, paths and reason text are never interpolated into this fixed text.
    const bundledClientId = bundledClientIds.get(listed.ref);
    const declaredClientId = 'clientId' in entry ? entry.clientId : undefined;
    const declaredNativeCommand = detection?.source === 'packageNode' ? detection.nativeInput?.command : undefined;
    const loginCommand =
      status === 'login-required' &&
      reason === 'auth_login_required' &&
      bundledClientId !== undefined &&
      declaredClientId === bundledClientId &&
      declaredNativeCommand === bundledClientId
        ? `${bundledClientId} auth login`
        : undefined;
    const readinessStatus =
      status === 'not-installed' && probeCommand
        ? 'not_installed'
        : status === 'unavailable'
          ? 'unknown'
          : status === 'login-required'
            ? 'login_required'
            : undefined;
    const row: CandidateRow = {
      id: listed.ref,
      label: probe.row.label,
      clientId: client.success ? client.data : ('acp' as const),
      ...(carriers ? { memberCarriers: carriers } : {}),
      // Only an explicit not-installed result is evidence that a client is absent.
      installed: status === 'ready' || status === 'login-required',
      models: [],
      ...metadata,
      // The declaration remains the neutral fallback when an adapter does not
      // emit its own carrier defaults yet.
      ...(metadata.defaultCarrier === undefined && carriers?.[0] ? { defaultCarrier: carriers[0] } : {}),
      ...(metadata.supportedCarriers === undefined && carriers ? { supportedCarriers: carriers } : {}),
      ...(hasAcp ? { acp: { agentProvider: listed.ref, command: 'plugin-agent', startupArgs: [] } } : {}),
      ...(probeCommand && (status === 'not-installed' || status === 'unavailable')
        ? { setupTarget: 'inline' as const, setupHint: probeCommand }
        : {}),
      ...(readinessStatus
        ? {
            readiness: {
              status: readinessStatus,
              checkedAt: Date.now(),
              ...(loginCommand ? { loginCommand } : {}),
            },
          }
        : {}),
    };
    return {
      kind: 'candidate',
      row,
      diagnostic: probeOutcome(probe.row.state),
      group: { pluginId: target.pluginId, clientId: row.clientId },
    };
  }

  async function observeListedAdapter(
    request: FastifyRequest,
    listed: AdapterDetection['binding'],
    signal: AbortSignal,
    refresh?: boolean,
  ) {
    const startedAt = performance.now();
    const outcome = await detectListedAdapter(listed, signal, refresh).catch(
      (error): DetectionOutcome => ({ kind: 'failed', reason: probeFailure(error) }),
    );
    logProbe(
      request,
      listed.ref,
      startedAt,
      outcome.kind === 'candidate' ? outcome.diagnostic : outcome.kind === 'skipped' ? 'excluded' : outcome.reason,
    );
    return outcome;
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
    const interrupted = (totalCount: number) => {
      logSummary({ totalCount, readyCount: 0, failureCount: 0, candidateCount: 0, readinessState: 'starting' });
      return { readiness: { state: 'starting', action: 'retry' } as const, candidates: [] };
    };
    try {
      let active = (await agentAdaptersV2?.list()) ?? [];
      const candidates: CandidateRow[] = [...readCustomAcp(projectRoot)];
      let state: AgentAccessReadiness['state'];
      // Only an empty automatic scan waits for the agent priority group. Manual scans and
      // already visible adapters must remain responsive during an unrelated installation.
      if (
        !active.length &&
        !candidates.length &&
        input.refresh === false &&
        initialPluginsStarting?.() &&
        waitForInitialPlugins
      ) {
        state = await waitForInitialPlugins(AbortSignal.any([lifetime.signal, AbortSignal.timeout(3_000)]));
      } else {
        const startupDeadline = performance.now() + 500;
        while (
          !active.length &&
          !candidates.length &&
          initialPluginsStarting?.() &&
          performance.now() < startupDeadline
        ) {
          try {
            await delay(50, undefined, { signal: lifetime.signal });
          } catch (error) {
            if (!lifetime.signal.aborted) throw error;
            break;
          }
          active = (await agentAdaptersV2?.list()) ?? [];
        }
        if (lifetime.signal.aborted) return interrupted(active.length);
        state = initialPluginsStarting?.() ? 'starting' : await (waitForInitialPlugins?.(lifetime.signal) ?? 'ready');
      }
      if (lifetime.signal.aborted) return interrupted(active.length);
      active = (await agentAdaptersV2?.list()) ?? [];
      const probes = await Promise.all(
        active.map((listed) => observeListedAdapter(request, listed, lifetime.signal, input.refresh)),
      );
      if (lifetime.signal.aborted) return interrupted(active.length);
      const partialFailures: { id: string; reason: PartialFailureReason }[] = [];
      const candidateGroups = new Map<CandidateRow, CandidateGroup>();
      probes.forEach((outcome, index) => {
        if (outcome.kind === 'candidate') {
          candidates.push(outcome.row);
          if (outcome.group) candidateGroups.set(outcome.row, outcome.group);
        } else if (outcome.kind === 'failed') partialFailures.push({ id: active[index].ref, reason: outcome.reason });
      });
      // One client per plugin/client identity: transport carriers are options, not clients.
      const detectedCandidates = aggregateCandidateGroups(candidates, candidateGroups);
      // A timed-out probe means this scan is incomplete. Even when startup is warm, claiming
      // 'ready' here would stop the first-run UI's retry loop on an empty candidate list.
      const timedOut = partialFailures.some(({ reason }) => reason === 'timeout');
      // Partial timeouts must not discard adapters that already answered. Only an incomplete
      // scan with no usable candidate is retryable; a usable candidate keeps the flow ready.
      const hasUsableCandidate = detectedCandidates.some(
        (candidate) =>
          candidate.installed === true &&
          candidate.requiresSetup !== true &&
          candidate.readiness?.status !== 'login_required',
      );
      const ready = (state === 'ready' || allBundledAdaptersActive(active)) && (hasUsableCandidate || !timedOut);
      const readiness: AgentAccessReadiness = ready
        ? { state: 'ready' }
        : { state: timedOut && !hasUsableCandidate ? 'starting' : state, action: 'retry' };
      logSummary({
        totalCount: active.length,
        readyCount: probes.filter((probe) => probe.kind === 'candidate' && probe.diagnostic === 'ready').length,
        failureCount: partialFailures.length,
        candidateCount: detectedCandidates.length,
        readinessState: readiness.state,
      });
      return {
        readiness,
        candidates: detectedCandidates,
        ...(partialFailures.length ? { partialFailures } : {}),
      };
    } catch (error) {
      if (lifetime.signal.aborted || isAbortError(error)) return interrupted(0);
      throw error;
    } finally {
      lifetime.close();
    }
  }

  async function readDshConnectionGenerationDetail(): Promise<DshConnectionGenerationDetail> {
    const binding = (await agentAdaptersV2?.list())?.find(({ ref }) => ref === dshDesktopAdapterRef);
    if (!binding) return { code: 'dsh_setup_adapter_unbound' };
    const authority = await inventory.readCurrentAuthority(officialDshClient.pluginId);
    if (!adapterGenerationMatches(authority?.instance, binding))
      return { code: 'dsh_setup_adapter_generation_mismatch' };
    if (!matchesInstalledOfficialSource(authority, officialDshClient))
      return { code: 'dsh_setup_plugin_source_untrusted' };
    return { generation: [binding.pluginInstanceId, binding.packageDigest, binding.lifecycleRevision].join(':') };
  }

  async function readDshConnectionGeneration() {
    return (await readDshConnectionGenerationDetail()).generation;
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
    refresh?: boolean,
  ) {
    if (state.status !== 'ready') return;
    const desktop = await findDshDesktop({ refresh }).catch(() => undefined);
    if (!desktop?.command || !desktop.startupArgs || desktop.state.status !== 'ready') return;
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
      const listed = (await agentAdaptersV2.list()).find((binding) => binding.ref === ref);
      if (!listed) return;
      // Inspect and prepare follow the same generation and bounded probe as recommendation.
      const outcome = await observeListedAdapter(request, listed, lifetime.signal);
      return outcome?.kind === 'candidate' ? outcome.row : undefined;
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
      const startedAt = performance.now();
      const probe = await probeAdapter(ref, lifetime.signal, refresh).catch((error) => {
        logProbe(request, adapterRef, startedAt, probeFailure(error));
        throw error;
      });
      logProbe(request, adapterRef, startedAt, probe ? probeOutcome(probe.row.state) : 'excluded');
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
    readDshConnectionGenerationDetail,
  };
}
