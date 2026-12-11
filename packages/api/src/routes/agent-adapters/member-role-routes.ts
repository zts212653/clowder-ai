import { basename, dirname, resolve } from 'node:path';
import { isDshLauncher } from '@cat-cafe/shared/dsh-launcher';
import {
  type AgentAccessRoleCard,
  type AgentAccessRoleMutation,
  type AgentAccessRoleMutationResult,
  type AgentAdapterEntry,
} from '@clowder-ai/agent-contract';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { MemberConfigurationConflict } from '../../config/member-config-revision.js';
import { MemberCreateConflict } from '../../config/member-create-receipt.js';
import { readRoles } from '../../domains/cats/roles/role-card.js';
import type { RuntimeCatInput } from '../../domains/cats/roles/role-mutations.js';
import {
  AGENT_PROVIDER_UNAVAILABLE,
  createMemberRoleStore,
  type DeclaredAgentProviderAvailability,
  DSH_DESKTOP_ADAPTER_REQUIRED,
} from '../../domains/cats/roles/role-store.js';
import { writeRole } from '../../domains/cats/roles/write-role.js';
import { sessionImplementationKey } from '../../domains/cats/services/agents/session-contract/implementation-registry.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../../domains/plugin/bundled-plugin-definitions.js';
import {
  officialFirstPartyPluginMetadata,
  resolveCanonicalFirstPartyPluginRef,
  resolveRuntimeMemberSessionRef,
} from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import type { PluginInventoryStore } from '../../domains/plugin/host-inventory/ports.js';
import { resolveActiveProjectRoot } from '../../utils/active-project-root.js';
import { resolveOwnerGate } from '../../utils/owner-gate.js';
import { resolveUserId } from '../../utils/request-identity.js';
import { dshLauncherProfileState, InvalidDshProfile } from '../native-dsh-profile.js';
import { requestLifetime } from '../plugin/plugin-webhook-forwarding-routes.js';

const bundlePresentations = BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
  producer.adapterDeclaration.adapters.map((adapter) => ({
    ref: sessionImplementationKey({ pluginId: manifest.pluginId, contributionId: adapter.id }),
    clientId: adapter.clientId,
    implicit: adapter.implicitBinding !== false,
    label: manifest.name,
    remote: (adapter as Extract<AgentAdapterEntry, { clientId: string }>).capabilities?.remoteHttp,
  })),
);
const bundledPresentationByRef = new Map(bundlePresentations.map((item) => [item.ref, item]));
const implicitPresentation = new Map(
  bundlePresentations.filter((item) => item.implicit).map((item) => [item.clientId, item]),
);

interface MemberRoleRouteOptions {
  projectRoot?: () => string;
  isDeclaredAgentProviderAvailable?: DeclaredAgentProviderAvailability;
}

export function memberRoleAccessError(request: FastifyRequest, operator: string) {
  if (resolveUserId(request) !== operator)
    return { status: 401, error: 'Member catalog requires an authenticated request' };
  return resolveOwnerGate(operator);
}

export type AgentRoleRead = (
  request: FastifyRequest,
  reply: FastifyReply,
  operator: string,
) => Promise<ReadonlyMap<string, AgentAccessRoleCard> | undefined>;

export function createAgentRoleRead({
  projectRoot = resolveActiveProjectRoot,
}: MemberRoleRouteOptions = {}): AgentRoleRead {
  return async (request, reply, operator) => {
    if (memberRoleAccessError(request, operator)) return;
    const lifetime = requestLifetime(request, reply);
    try {
      const store = createMemberRoleStore({ projectRoot: projectRoot(), operation: 'read', signal: lifetime.signal });
      const cards = await readRoles(store, (cat, explicitProvider) => {
        const selected = explicitProvider
          ? resolveRuntimeMemberSessionRef({
              clientId: cat.clientId,
              carrier: cat.carrier,
              agentProvider: explicitProvider,
            })
          : undefined;
        const declared =
          selected && 'pluginId' in selected
            ? bundledPresentationByRef.get(sessionImplementationKey(selected))
            : undefined;
        const client = declared ?? implicitPresentation.get(cat.clientId);
        const protocolLabel = cat.carrier === cat.clientId ? `${cat.carrier.toUpperCase()} Client` : cat.clientId;
        return {
          id: cat.clientId,
          label: client?.label ?? protocolLabel,
          type: explicitProvider ? 'plugin' : client?.remote ? 'cloud' : 'legacy',
        };
      });
      return new Map(cards.map((card) => [card.id, card]));
    } catch (error) {
      // A client that navigates away aborts request work. That is not a server failure and
      // must not surface as a 500 "This operation was aborted" in the API log.
      if (lifetime.signal.aborted) return;
      throw error;
    } finally {
      lifetime.close();
    }
  };
}

export type AgentRoleWrite = (
  request: FastifyRequest,
  reply: FastifyReply,
  operator: string,
  mutation: AgentAccessRoleMutation,
  validateNew?: (input: RuntimeCatInput) => void | Promise<void>,
) => Promise<Extract<AgentAccessRoleMutationResult, { status: 'committed' | 'bound' }>>;

export class AgentProviderUnavailable extends Error {
  constructor() {
    super('选择的插件客户端已不可用，请重新选择。');
  }
}

export function createAgentRoleWrite(
  inventory: Pick<PluginInventoryStore, 'readCurrentAuthority'>,
  { projectRoot = resolveActiveProjectRoot, isDeclaredAgentProviderAvailable }: MemberRoleRouteOptions = {},
  dshDesktopOnboardingOwned?: (command: string) => Promise<boolean>,
): AgentRoleWrite {
  return async (request, reply, operator, mutation, validateNew) => {
    const denied = memberRoleAccessError(request, operator);
    if (denied) throw Object.assign(new Error(denied.error), { statusCode: denied.status });
    const lifetime = requestLifetime(request, reply);
    try {
      let dshDesktopAdapterRequired: true | undefined;
      if (
        dshDesktopOnboardingOwned &&
        mutation.kind === 'create' &&
        mutation.input.configurationSource === 'native_tool'
      ) {
        const { acp, agentProvider, env } = mutation.input;
        if (
          acp &&
          !(agentProvider === undefined ? acp.agentProvider : agentProvider) &&
          acp.transport !== 'httpstream'
        ) {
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
      let effectiveMutation = mutation;
      if (mutation.kind === 'create') {
        const { clientId, carrier, agentProvider, acp } = mutation.input;
        const canonical = resolveCanonicalFirstPartyPluginRef(clientId, carrier);
        if (canonical && 'pluginId' in canonical) {
          const choice = agentProvider === undefined ? acp?.agentProvider : agentProvider;
          const requested = officialFirstPartyPluginMetadata(choice);
          if (requested && (requested.clientId !== clientId || !carrier || !requested.memberCarriers.includes(carrier)))
            throw new AgentProviderUnavailable();
          if (requested && choice !== sessionImplementationKey(requested.ref)) {
            effectiveMutation = {
              ...mutation,
              input: { ...mutation.input, agentProvider: sessionImplementationKey(requested.ref) },
            };
          }
          const strict = process.platform === 'win32';
          if (choice === undefined || (strict && choice === null)) {
            const canonicalAuthority = await inventory.readCurrentAuthority(canonical.pluginId);
            if (
              canonicalAuthority?.instance.lifecycleState === 'installed' &&
              canonicalAuthority.instance.activationState === 'enabled' &&
              canonicalAuthority.instance.runtimeState === 'healthy'
            ) {
              effectiveMutation = {
                ...mutation,
                input: { ...mutation.input, agentProvider: sessionImplementationKey(canonical) },
              };
            } else if (strict) {
              throw new AgentProviderUnavailable();
            }
          }
        }
      }
      const root = projectRoot();
      const store = createMemberRoleStore({
        projectRoot: root,
        operation: 'write',
        signal: lifetime.signal,
        isDeclaredAgentProviderAvailable,
        requireCreationAdapter: dshDesktopAdapterRequired,
      });
      const value = await writeRole(store, effectiveMutation, async (input) => {
        const { acp, configurationSource, env } = input;
        if (
          acp &&
          configurationSource === 'native_tool' &&
          dshLauncherProfileState(acp.command, acp.startupArgs, root, env?.DSH_HOME) === 'acp_profile_invalid'
        )
          throw new InvalidDshProfile('DSH 的现有 ACP profile 无效，请先在客户端修复配置。');
        await validateNew?.(input);
      });
      if (value.status === 'conflict') throw new MemberConfigurationConflict();
      if (value.status === 'invalid_dsh_profile')
        throw new InvalidDshProfile('DSH 的现有 ACP profile 无效，请先在客户端修复配置。');
      if (value.status === 'creation_conflict') throw new MemberCreateConflict(value.message);
      return value;
    } catch (error) {
      if (error instanceof Error && error.message === AGENT_PROVIDER_UNAVAILABLE) throw new AgentProviderUnavailable();
      if (error instanceof Error && error.message === DSH_DESKTOP_ADAPTER_REQUIRED)
        throw new MemberCreateConflict('请重新检测客户端，选择 DSH Desktop 插件后再创建成员。');
      throw error;
    } finally {
      lifetime.close();
    }
  };
}
