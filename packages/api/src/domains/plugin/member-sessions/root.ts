import { catRegistry, createCatId } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import { agentAdapterEntries } from '@clowder-ai/agent-contract';
import { getCatModel } from '../../../config/cat-models.js';
import type { InvocationDeps } from '../../cats/services/agents/invocation/invoke-single-cat.js';
import { compileL0ViaSubprocess } from '../../cats/services/agents/providers/l0-compiler.js';
import type { AgentRegistry } from '../../cats/services/agents/registry/AgentRegistry.js';
import type { SessionImplementationRegistry } from '../../cats/services/agents/session-contract/implementation-registry.js';
import { RegisteredSessionAgentService } from '../../cats/services/agents/session-contract/registered-session-agent-service.js';
import type { FileProfileRepository } from '../../cats/services/profile/ProfileRepository.js';
import type { IMessageStore } from '../../cats/services/stores/ports/MessageStore.js';
import type { IThreadStore } from '../../cats/services/stores/ports/ThreadStore.js';
import type { ITurnExecutionStore } from '../../cats/services/stores/ports/TurnExecutionStore.js';
import { isVerifiedAgentArchive } from '../declared/agent-adapter/verified-agent-archive.js';
import { codexAdapter } from '../declared/agent-adapter-official-clients.js';
import { RedisPluginPrivateStorage } from '../host-surface/plugin-private-storage.js';
import type { DormantPluginRuntimeComposition } from '../runtime-composition.js';
import { createMemberSessionHost } from './host.js';
import { createMemberSessionMessaging } from './messaging.js';
import { createMemberOwnerDelegation } from './owner-delegation.js';
import { createMemberProfileMemory } from './profile-memory.js';
import { createMemberResourceDescription } from './resources.js';
import { createMemberSessionRouter } from './router.js';
import { createMemberRuntime } from './runtime.js';
import { createPluginMemberSessions } from './service.js';
import { MemberSessionStore } from './store.js';
import type { MemberSessionScope } from './types.js';
import { createMemberWorkspaces } from './workspace.js';

/** Production composition of existing account, Queue, profile and plugin ports.
 * No world/game rules or provider credentials cross the module surface. */
export function createRootMemberSessions(deps: {
  readonly redis: RedisClient;
  readonly ownerUserId: string;
  readonly projectRoot: string;
  readonly agents: AgentRegistry;
  readonly sessionImplementations: SessionImplementationRegistry;
  readonly threads: IThreadStore;
  readonly messages: IMessageStore;
  readonly readMessageTargets: (threadId: string, messageId: string) => Promise<readonly string[]>;
  readonly turns: ITurnExecutionStore;
  readonly profiles: FileProfileRepository;
  pluginRuntime(): DormantPluginRuntimeComposition;
  invocationDeps(): InvocationDeps;
}) {
  const storage = new RedisPluginPrivateStorage(deps.redis, 'host-member-sessions:v1');
  const installed = async (scope: MemberSessionScope) => {
    await scope.assertCurrent();
    if (scope.ownerUserId !== deps.ownerUserId) throw new Error('member_session_owner_mismatch');
    const authority = await deps.pluginRuntime().inventoryStore.readAuthority(scope.pluginInstanceId);
    const instance = authority?.instance;
    const pkg = authority?.packageRecord?.packageDigest === scope.packageDigest ? authority.packageRecord : undefined;
    if (
      !instance ||
      instance.packageDigest !== scope.packageDigest ||
      instance.lifecycleState !== 'installed' ||
      instance.activationState !== 'enabled' ||
      instance.configReadiness !== 'ready' ||
      pkg?.packageState !== 'installed' ||
      !pkg.manifest
    )
      throw new Error('member_session_installation_unavailable');
    await scope.assertCurrent();
    return { instance, pkg, manifest: pkg.manifest };
  };
  const profiles = createMemberProfileMemory(deps.profiles);
  const workspaces = createMemberWorkspaces({
    projectRoot: deps.projectRoot,
    storage,
    threads: deps.threads,
    assertInstallation: installed,
  });

  const runtimeServices = {
    config(catId: string) {
      const cat = catRegistry.tryGet(createCatId(catId));
      if (!cat || !deps.agents.has(catId)) throw new Error('member_target_unavailable');
      return { ...cat.config, defaultModel: getCatModel(catId) };
    },
    async service(catId: string, config: import('@cat-cafe/shared').CatConfig) {
      if (!deps.agents.has(catId)) throw new Error('member_target_unavailable');
      if (config.clientId !== 'openai') return deps.agents.get(catId);
      const registry = deps.sessionImplementations;
      const runtime = deps.pluginRuntime();
      const authority = await runtime.inventoryStore.readCurrentAuthority(codexAdapter.pluginId);
      const instance = authority?.instance;
      const rootPackage = authority?.packageRecord;
      const declaration =
        instance && runtime.agentAdaptersV2.declaration(instance.pluginInstanceId, instance.packageDigest);
      const contribution =
        declaration && agentAdapterEntries(declaration).find(({ id }) => id === codexAdapter.contributionId);
      const member = createCatId(catId);
      const registration = registry.registrationToken(codexAdapter);
      const registered = registry.resolve(codexAdapter, { catId: member });
      const ready =
        instance?.pluginId === codexAdapter.pluginId &&
        instance.lifecycleState === 'installed' &&
        instance.activationState === 'enabled' &&
        instance.runtimeState === 'healthy' &&
        instance.configReadiness === 'ready' &&
        rootPackage?.packageDigest === instance.packageDigest &&
        rootPackage.packageState === 'installed' &&
        contribution !== undefined &&
        rootPackage.manifest?.pluginId === instance.pluginId &&
        rootPackage.manifest.version === rootPackage.version &&
        /^sha512-[A-Za-z0-9+/]{86}==$/.test(rootPackage.packageDigest) &&
        isVerifiedAgentArchive({ instance, packageRecord: rootPackage }, contribution) &&
        registered?.windowsProviderHosts === true;
      return new RegisteredSessionAgentService({
        catId: member,
        ref: codexAdapter,
        registry,
        metadata: { provider: 'openai', model: config.defaultModel },
        authorizeScopedMemberTools: () =>
          ready &&
          registry.registrationToken(codexAdapter) === registration &&
          registered.contextIdentity?.carrier === 'exec_json',
        nativePreparation: {
          injectsL0Natively: () => true,
          freshnessCarrierCapability: () => ({
            provider: 'openai_codex',
            carrier: 'codex_exec_json',
            deliverySemantics: 'unsupported',
            activeInvocationGuidance: 'unsupported',
          }),
        },
        async resolveInstructions(options) {
          const identity = await compileL0ViaSubprocess({
            catId,
            projection: 'scoped-member',
            frozenInput: options.frozenL0Input,
            requireFrozenInput: true,
          });
          return (
            identity +
            (identity.endsWith('\n') ? '\n' : '\n\n') +
            'Codex output boundary: do not append the cat signature to commentary/progress messages; append it exactly once, only at the end of the final response.'
          );
        },
      });
    },
  };
  const runtime = createMemberRuntime({
    ...runtimeServices,
    workspace: (input, scope, config) => workspaces.freeze(input, scope, config.clientId),
  });
  const messaging = createMemberSessionMessaging(async (scope) => {
    const { instance, manifest } = await installed(scope);
    return {
      pluginId: instance.pluginId,
      pluginInstanceId: scope.pluginInstanceId,
      ownerUserId: scope.ownerUserId,
      manifest,
      threadStore: deps.threads,
      messageStore: deps.messages,
      readMessageTargets: deps.readMessageTargets,
      messaging: deps.pluginRuntime().messaging,
    };
  });
  const sessions = createPluginMemberSessions({
    storage,
    assertOwnerDelegation: createMemberOwnerDelegation({ messages: deps.messages, threads: deps.threads }),
    canonicalExecution: { turns: deps.turns, messages: deps.messages },
    messaging,
    resolveMemory: profiles.resolve,
    resolveRuntime: runtime.snapshot,
    describeResources: async (catId, scope) => {
      await installed(scope);
      return createMemberResourceDescription({
        ...runtimeServices,
        projectRoot: deps.projectRoot,
        async memory(catId, scope) {
          const refs = await profiles.list({ ...scope, catId });
          return Promise.all(
            refs.map(async (ref) => {
              const snapshot = await profiles.resolve(ref, { ...scope, catId });
              return { ...ref, bytes: Buffer.byteLength(snapshot.text) };
            }),
          );
        },
      })(catId, scope);
    },
    threadCreation: {
      store: deps.threads,
      workspace: workspaces.create,
    },
    async assertInstallation(scope, contributionId) {
      const { manifest } = await installed(scope);
      if (manifest.contributions?.filter((c) => c.type === 'mcp' && c.id === contributionId).length !== 1)
        throw new Error('member_native_contribution_unavailable');
      await deps.pluginRuntime().supervisor.resolveNativeMcpLaunch({
        mode: 'plugin_native',
        pluginInstanceId: scope.pluginInstanceId,
        contributionId,
      });
      await scope.assertCurrent();
    },
    async assertThread(ownerUserId, threadId, catId) {
      const thread = await deps.threads.get(threadId);
      if (
        !thread ||
        thread.deletedAt ||
        thread.createdBy !== ownerUserId ||
        !thread.participants.includes(createCatId(catId))
      )
        throw new Error('member_session_thread_unavailable');
    },
  });
  const host = createMemberSessionHost(sessions);
  return {
    forInstance: host.forInstance,
    assertCallback: host.assertCallback,
    profileReferences: profiles.list,
    routing: createMemberSessionRouter({
      sessions,
      store: new MemberSessionStore(storage),
      messaging,
      memory: profiles.resolve,
      acquire: runtime.acquire,
      executionScope: host.executionScope,
      executionSignal: host.executionSignal,
      registerCallback: host.registerCallback,
      finishExecution: host.finishExecution,
      invocationDeps: deps.invocationDeps,
      native: (policy) => deps.pluginRuntime().supervisor.resolveNativeMcpLaunch(policy),
    }),
  };
}
