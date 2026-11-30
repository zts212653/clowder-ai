import { basename, dirname, resolve } from 'node:path';
import { isDshLauncher } from '@cat-cafe/shared/dsh-launcher';
import {
  AGENT_ACCESS_PLUGIN_ID,
  type AgentAccessDetection,
  type AgentAccessReadiness,
  type AgentAccessRoleCard,
  type AgentAccessRoleMutation,
  type AgentAccessRoleMutationResult,
  agentAccessClientDirectorySchema,
  agentAccessDetectionSchema,
  agentAccessDetectRequestSchema,
  agentAccessRoleCardsSchema,
  agentAccessRoleMutationResultSchema,
} from '@clowder-ai/agent-contract';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MemberConfigurationConflict } from '../config/member-config-revision.js';
import { MemberCreateConflict } from '../config/member-create-receipt.js';
import { parsePluginAgentRef } from '../domains/cats/services/agents/session-contract/plugin-agent-provider.js';
import { AGENT_PROVIDER_UNAVAILABLE, DSH_DESKTOP_ADAPTER_REQUIRED } from '../domains/plugin/agent-access/role-store.js';
import {
  withPluginOwnerRequest,
  withPluginOwnerWebhook,
} from '../domains/plugin/carrier/plugin-owner-request-context.js';
import type { PluginRuntimeCarrierRouter } from '../domains/plugin/carrier/runtime-carrier.js';
import type { createAgentAdapterAccess } from '../domains/plugin/declared/agent-adapter-access.js';
import { findDshAdapterDesktop } from '../domains/plugin/declared/agent-adapter-native/agent-adapter-dsh-native-grant.js';
import {
  dshDesktopAdapterRef,
  matchesOfficialAgentCatalog,
  matchesOfficialAgentSource,
  officialDshClient,
  officialNativeClients,
} from '../domains/plugin/declared/agent-adapter-official-clients.js';
import type { InventoryAuthority, PluginInventoryStore } from '../domains/plugin/host-inventory/ports.js';
import type { PluginInstanceRecord } from '../domains/plugin/host-inventory/types.js';
import { InvalidDshProfile } from './native-dsh-profile.js';
import { requestLifetime } from './plugin/plugin-webhook-forwarding-routes.js';
import { pluginAccessError, requirePluginReadAccess } from './plugin-access-guards.js';

const detectionRequestSchema = agentAccessDetectRequestSchema.extend({ adapterRef: z.string().max(200).optional() });
type AdapterDetection = Awaited<ReturnType<ReturnType<typeof createAgentAdapterAccess>['detect']>>;

export function registerAgentAccessRoutes(
  app: FastifyInstance,
  {
    inventory,
    runtime,
    agentAdapters,
    findDshDesktop = findDshAdapterDesktop,
  }: {
    inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>;
    runtime: Pick<PluginRuntimeCarrierRouter, 'attemptInvoke'>;
    agentAdapters?: Pick<ReturnType<typeof createAgentAdapterAccess>, 'list' | 'detect'>;
    findDshDesktop?: typeof findDshAdapterDesktop;
  },
) {
  app.get('/api/agent-access/v1/clients', async (request, reply) => {
    const access = requirePluginReadAccess(request);
    if ('error' in access) return pluginAccessError(reply, access);
    const result = await readAgentAccess(request, reply, access.operator, 'configure', {});
    if ('readiness' in result) return { readiness: result.readiness, clients: [] };
    const directory = agentAccessClientDirectorySchema.safeParse(result.value);
    return directory.success
      ? { readiness: { state: 'ready' }, ...directory.data }
      : { readiness: { state: 'failed', action: 'retry' }, clients: [] };
  });

  app.post('/api/agent-access/v1/detect', async (request, reply) => {
    const access = requirePluginReadAccess(request);
    if ('error' in access) return pluginAccessError(reply, access);
    const parsed = detectionRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid Agent access detection request' });
    const { adapterRef, refresh } = parsed.data;
    return adapterRef === undefined
      ? detectForMembers(request, reply, access.operator, parsed.data)
      : detectSelectedAdapter(request, reply, adapterRef, refresh);
  });

  async function detectForMembers(
    request: FastifyRequest,
    reply: FastifyReply,
    operator: string,
    input: { refresh?: boolean },
  ) {
    if (!agentAdapters) return readDetection(request, reply, operator, input);
    const lifetime = requestLifetime(request, reply);
    const adapters = agentAdapters;
    try {
      const [dshOwned, active] = await Promise.all([dshDesktopOnboardingOwned(), adapters.list()]);
      const legacy = await readDetection(request, reply, operator, input, dshOwned ? true : undefined);
      // An installed, trusted split package owns its former discovery entry even while disabled.
      const legacyCandidates = (
        await Promise.all(
          legacy.candidates.map(async (candidate) => {
            // Older Agent Access packages can still return a Desktop descriptor.
            if (dshOwned && candidate.dshDesktop) return undefined;
            const client = officialNativeClients.find(({ legacyDiscoveryId }) => legacyDiscoveryId === candidate.id);
            if (!client) return candidate;
            const authority = await inventory.readCurrentAuthority(client.pluginId);
            if (
              authority?.instance.lifecycleState === 'installed' &&
              matchesOfficialAgentCatalog(client, authority.packageRecord?.provenance)
            )
              return undefined;
            return candidate;
          }),
        )
      ).filter((candidate) => candidate !== undefined);
      if (!active.length) return { ...legacy, candidates: legacyCandidates };
      const probes = await Promise.all(
        active.map(async ({ ref }) => {
          const target = parsePluginAgentRef(ref);
          const result = target
            ? await adapters
                .detect(target, {
                  refresh: input.refresh,
                  signal: lifetime.signal,
                  ...(ref === dshDesktopAdapterRef ? { catalog: officialDshClient } : {}),
                })
                .catch(() => undefined)
            : undefined;
          const desktop = ref === dshDesktopAdapterRef && result ? await projectDshDesktop(result) : undefined;
          return { ref, rows: result?.candidates ?? [], desktop };
        }),
      );
      const candidates: AgentAccessDetection['candidates'] = [];
      const partialFailures = [...(legacy.partialFailures ?? [])];
      probes.forEach(({ ref, rows, desktop }) => {
        const candidate =
          rows.find(({ state }) => state.status === 'ready') ??
          rows.find(({ state }) => state.status === 'login-required') ??
          rows.find(({ state }) => state.status === 'not-installed');
        if (!candidate || (ref === dshDesktopAdapterRef && candidate.state.status === 'ready' && !desktop)) {
          partialFailures.push({ id: ref });
          return;
        }
        if (desktop) {
          candidates.push(desktop);
          return;
        }
        candidates.push({
          id: ref,
          label: candidate.label,
          clientId: 'acp',
          installed: candidate.state.status !== 'not-installed',
          models: [],
          acp: { agentProvider: ref, command: 'plugin-agent', startupArgs: [] },
          ...(candidate.state.status === 'login-required'
            ? { readiness: { status: 'login_required', checkedAt: Date.now() } }
            : {}),
        });
      });
      if (legacy.readiness.state !== 'ready' && !candidates.length) return legacy;
      const adapterIds = new Set(candidates.map(({ id }) => id));
      return {
        readiness: { state: 'ready' },
        candidates: [...legacyCandidates.filter(({ id }) => !adapterIds.has(id)), ...candidates],
        ...(partialFailures.length ? { partialFailures } : {}),
      };
    } finally {
      lifetime.close();
    }
  }

  async function dshDesktopOnboardingOwned(command?: string) {
    if (!agentAdapters) return false;
    const authority = await inventory.readCurrentAuthority(officialDshClient.pluginId);
    if (
      authority?.instance.lifecycleState !== 'installed' ||
      !matchesOfficialAgentSource(
        officialDshClient,
        officialDshClient,
        authority.packageRecord?.provenance,
        authority.instance.packageDigest,
      )
    )
      return false;
    const desktop = await findDshDesktop().catch(() => undefined);
    if (!desktop?.command || desktop.state.status !== 'ready') return false;
    return command === undefined || resolve(command) === resolve(desktop.command);
  }

  async function projectDshDesktop(result: AdapterDetection) {
    if (!result.candidates.some(({ id, state }) => id === officialDshClient.contributionId && state.status === 'ready'))
      return;
    const desktop = await findDshDesktop().catch(() => undefined);
    if (!desktop?.command) return;
    const authority = await inventory.readCurrentAuthority(officialDshClient.pluginId);
    const { binding } = result;
    if (
      authority?.instance.activationState !== 'enabled' ||
      authority.instance.runtimeState !== 'healthy' ||
      authority.instance.pluginInstanceId !== binding.pluginInstanceId ||
      authority.instance.packageDigest !== binding.packageDigest ||
      authority.instance.lifecycleRevision !== binding.lifecycleRevision ||
      !matchesOfficialAgentSource(
        officialDshClient,
        officialDshClient,
        authority.packageRecord?.provenance,
        authority.instance.packageDigest,
      )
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
    if (ref !== dshDesktopAdapterRef || !agentAdapters) return;
    const lifetime = requestLifetime(request, reply);
    try {
      const result = await agentAdapters
        .detect(officialDshClient, { catalog: officialDshClient, signal: lifetime.signal })
        .catch(() => undefined);
      return result ? await projectDshDesktop(result) : undefined;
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
    try {
      const result = await agentAdapters?.detect(ref, { refresh: refresh ?? false, signal: lifetime.signal });
      if (result) {
        const observed = result.candidates.some(({ state }) => state.status !== 'unavailable');
        return reply.code(observed ? 200 : 503).send({
          readiness: { state: observed ? 'ready' : 'unavailable' },
          candidates: result.candidates,
          adapterOrigin: result.binding,
        });
      }
    } catch {
      request.log.warn({ adapterRef }, 'Agent adapter detection unavailable');
    } finally {
      lifetime.close();
    }
    return reply.code(503).send({ readiness: { state: 'unavailable' }, candidates: [] });
  }

  async function readDetection(
    request: FastifyRequest,
    reply: FastifyReply,
    operator: string,
    input: { refresh?: boolean },
    omitDshDesktopOnboarding?: true,
  ): Promise<AgentAccessDetection & { readiness: AgentAccessReadiness }> {
    const result = await readAgentAccess(request, reply, operator, 'detect', input, omitDshDesktopOnboarding);
    if ('readiness' in result) return { readiness: result.readiness, candidates: [] };
    const detection = agentAccessDetectionSchema.safeParse(result.value);
    return detection.success
      ? { readiness: { state: 'ready' } as const, ...detection.data }
      : { readiness: { state: 'failed', action: 'retry' } as const, candidates: [] };
  }

  async function readAgentAccess(
    request: FastifyRequest,
    reply: FastifyReply,
    operator: string,
    method: 'detect' | 'configure',
    input: unknown,
    omitDshDesktopOnboarding?: true,
  ): Promise<{ readiness: AgentAccessReadiness } | { value: unknown }> {
    const current = currentAgentAccess(await inventory.readCurrentAuthority(AGENT_ACCESS_PLUGIN_ID));
    if ('readiness' in current) return current;
    const { pluginInstanceId, packageDigest, lifecycleRevision } = current;
    const result = await invokeOwnerAgentAccess(
      request,
      reply,
      current,
      operator,
      'read',
      method,
      input,
      runtime,
      omitDshDesktopOnboarding,
    );
    const after = (await inventory.readCurrentAuthority(AGENT_ACCESS_PLUGIN_ID))?.instance;
    if (
      after?.pluginInstanceId !== pluginInstanceId ||
      after.packageDigest !== packageDigest ||
      after.lifecycleRevision !== lifecycleRevision ||
      after.runtimeState !== 'healthy'
    )
      return { readiness: { state: 'starting' } };
    if (result.status === 'returned') return { value: result.value };
    request.log.warn({ pluginInstanceId, packageDigest, method }, 'Agent access read failed');
    return { readiness: { state: 'failed', action: 'retry' } };
  }

  async function readLegacyNativeRuntimes(
    _projectRoot: string,
    refresh: boolean,
    request: FastifyRequest,
    reply: FastifyReply,
    operator: string,
  ) {
    const detected = await readDetection(request, reply, operator, { refresh });
    if (detected.readiness.state !== 'ready') {
      return reply.code(503).send({ error: 'Agent 插件未就绪', readiness: detected.readiness });
    }
    return { runtimes: detected.candidates, authenticationStatus: 'local_checked' };
  }

  return { readLegacyNativeRuntimes, readDetection, readDshAdapterDesktop, dshDesktopOnboardingOwned };
}

function currentAgentAccess(
  authority: InventoryAuthority | undefined,
): PluginInstanceRecord | { readiness: AgentAccessReadiness } {
  const instance = authority?.instance;
  if (!instance || instance.lifecycleState !== 'installed')
    return { readiness: { state: 'missing', action: 'install' } };
  if (!authority.packageRecord?.manifest) return { readiness: { state: 'incompatible', action: 'repair' } };
  if (instance.activationState === 'disabled' || instance.activationState === 'disabling')
    return { readiness: { state: 'disabled', action: 'enable' } };
  if (
    instance.activationState === 'error' ||
    instance.runtimeState === 'crashed' ||
    instance.configReadiness !== 'ready'
  )
    return { readiness: { state: 'failed', action: 'repair' } };
  if (instance.activationState !== 'enabled' || instance.runtimeState !== 'healthy')
    return { readiness: { state: 'starting' } };
  return instance;
}

export type AgentRoleRead = (
  request: FastifyRequest,
  reply: FastifyReply,
  operator: string,
) => Promise<ReadonlyMap<string, AgentAccessRoleCard> | undefined>;

export function createAgentRoleRead(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<PluginRuntimeCarrierRouter, 'attemptInvoke'>,
): AgentRoleRead {
  return async (request, reply, operator) => {
    const instance = currentAgentAccess(await inventory.readCurrentAuthority(AGENT_ACCESS_PLUGIN_ID));
    if ('readiness' in instance) return;
    const outcome = await invokeOwnerAgentAccess(request, reply, instance, operator, 'read', 'readRoles', {}, runtime);
    if (outcome.status === 'failed') return;
    const cards = agentAccessRoleCardsSchema.safeParse(outcome.value);
    if (cards.success) return new Map(cards.data.map((card) => [card.id, card]));
  };
}

export type AgentRoleWrite = (
  request: FastifyRequest,
  reply: FastifyReply,
  operator: string,
  mutation: AgentAccessRoleMutation,
) => Promise<Extract<AgentAccessRoleMutationResult, { status: 'committed' | 'bound' }>>;

export class AgentProviderUnavailable extends Error {
  constructor() {
    super('选择的插件客户端已不可用，请重新选择。');
  }
}

export function createAgentRoleWrite(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  runtime: Pick<PluginRuntimeCarrierRouter, 'attemptInvoke'>,
  dshDesktopOnboardingOwned?: (command: string) => Promise<boolean>,
): AgentRoleWrite {
  return async (request, reply, operator, mutation) => {
    const instance = currentAgentAccess(await inventory.readCurrentAuthority(AGENT_ACCESS_PLUGIN_ID));
    if ('readiness' in instance)
      throw Object.assign(new Error('Agent 插件未就绪，请在插件页检查状态后重试。'), { statusCode: 503 });
    let dshDesktopAdapterRequired: true | undefined;
    if (
      dshDesktopOnboardingOwned &&
      mutation.kind === 'create' &&
      mutation.input.configurationSource === 'native_tool'
    ) {
      const { acp, agentProvider, env } = mutation.input;
      if (acp && !(agentProvider === undefined ? acp.agentProvider : agentProvider) && acp.transport !== 'httpstream') {
        const { command, startupArgs } = acp;
        const [flag, profile, patchFlag, patch] = startupArgs;
        const home = env?.DSH_HOME;
        const preparedDesktop =
          startupArgs.length === 4 &&
          patchFlag === '--patch' &&
          patch &&
          home &&
          /^member-[0-9a-f-]{36}\.patch\.yml$/i.test(basename(patch)) &&
          basename(dirname(resolve(home))) === 'dsh-desktop' &&
          dirname(resolve(patch)) === resolve(home);
        if (
          isDshLauncher(command, startupArgs) &&
          flag === '--profile' &&
          profile === 'acp' &&
          (startupArgs.length === 2 || preparedDesktop) &&
          (await dshDesktopOnboardingOwned(command))
        )
          dshDesktopAdapterRequired = true;
      }
    }
    const result = await invokeOwnerAgentAccess(
      request,
      reply,
      instance,
      operator,
      'write',
      'writeRole',
      mutation,
      runtime,
      dshDesktopAdapterRequired,
    );
    if (result.status === 'failed') {
      if (result.error instanceof Error && result.error.message === AGENT_PROVIDER_UNAVAILABLE)
        throw new AgentProviderUnavailable();
      if (result.error instanceof Error && result.error.message === DSH_DESKTOP_ADAPTER_REQUIRED)
        throw new MemberCreateConflict('请重新检测客户端，选择 DSH Desktop 插件后再创建成员。');
      throw result.error;
    }
    const value = agentAccessRoleMutationResultSchema.parse(result.value);
    if (value.status === 'conflict') throw new MemberConfigurationConflict();
    if (value.status === 'invalid_dsh_profile')
      throw new InvalidDshProfile('DSH 的现有 ACP profile 无效，请先在客户端修复配置。');
    if (value.status === 'creation_conflict') throw new MemberCreateConflict(value.message);
    return value;
  };
}

async function invokeOwnerAgentAccess(
  request: FastifyRequest,
  reply: FastifyReply,
  instance: PluginInstanceRecord,
  userId: string,
  operation: 'read' | 'write',
  method: string,
  input: unknown,
  runtime: Pick<PluginRuntimeCarrierRouter, 'attemptInvoke'>,
  dshDesktopAdapterRequired?: true,
) {
  const lifetime = requestLifetime(request, reply);
  const { pluginInstanceId } = instance;
  try {
    return await withPluginOwnerRequest(
      {
        pluginId: AGENT_ACCESS_PLUGIN_ID,
        contributionId: method,
        userId,
        operation,
        signal: lifetime.signal,
        ...(dshDesktopAdapterRequired ? { dshDesktopAdapterRequired } : {}),
      },
      () =>
        withPluginOwnerWebhook(
          AGENT_ACCESS_PLUGIN_ID,
          method,
          pluginInstanceId,
          false,
          () => {},
          () => runtime.attemptInvoke(pluginInstanceId, method, input),
        ),
    );
  } finally {
    lifetime.close();
  }
}
