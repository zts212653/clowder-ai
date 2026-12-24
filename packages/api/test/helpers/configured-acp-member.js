import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createMcodeNativeCompaction } from '../../dist/domains/cats/services/agents/providers/acp/mcode-native-compaction.js';
import { AgentSessionBridgeService } from '../../dist/domains/cats/services/agents/session-contract/AgentSessionBridgeService.js';
import { createAcpStdioLeases } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-leases.js';
import { createAcpStdioSessionProvider } from '../../dist/domains/cats/services/agents/session-contract/acp-stdio-session-provider.js';
import {
  createConfiguredAcpMember,
  createDeclaredAcpMember,
} from '../../dist/domains/cats/services/agents/session-contract/configured-acp-member.js';
import { SessionImplementationRegistry } from '../../dist/domains/cats/services/agents/session-contract/implementation-registry.js';
import { registerPluginAgentProvider } from '../../dist/domains/cats/services/agents/session-contract/plugin-agent-provider-registration.js';
import { RegisteredSessionAgentService } from '../../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';

/** These admission-only fixtures do not attest trust in the runner's inherited Temp ancestor ACLs. */
export function configuredAcpMemberForAdmission(t, input) {
  const previousMode = process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
  if (process.platform === 'win32') process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = 'trusted-host';
  let member;
  try {
    member = createConfiguredAcpMember({
      ...input,
      acpConfig: {
        command: process.execPath,
        startupArgs: [],
        bootstrapRoot: join(input.projectRoot, 'bootstrap'),
        ...input.acpConfig,
      },
    });
  } finally {
    if (previousMode === undefined) delete process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE;
    else process.env.CAT_CAFE_WINDOWS_ACP_BOOTSTRAP_MODE = previousMode;
  }
  t.after(() => member.stop());
  return member;
}

export async function openAcpFixture(t, input, explicitlyBound) {
  if (!explicitlyBound) {
    const member = createConfiguredAcpMember(input);
    return { member, service: member.service };
  }
  let member;
  const ref = { pluginId: 'local.acp-compatibility-fixture', contributionId: 'agent' };
  const registry = new SessionImplementationRegistry();
  const registration = registerPluginAgentProvider(registry, {
    pluginId: ref.pluginId,
    declaration: { id: ref.contributionId, transport: 'acp', acp: input.acpConfig },
    createProvider: (declaration) =>
      createDeclaredAcpMember(
        () => ({ ...input, acpConfig: declaration.acp }),
        (created) => {
          member = created;
        },
      ),
  });
  t.after(() => registration.unregister());
  const service = new RegisteredSessionAgentService({ catId: input.config.id, ref, registry });
  await service.prepare();
  return { member, service };
}

/** Run the production session and lease boundaries with an in-memory ACP wire. */
export function scriptedAcpMember({
  config,
  client,
  initializedClient,
  projectRoot,
  model = config.defaultModel,
  acpConfig = {},
  multiplex = true,
  nativeCompaction = false,
  assertCurrent = () => {},
  predecessor,
}) {
  const lifetime = new AbortController();
  const leases = createAcpStdioLeases({
    lifetime: lifetime.signal,
    ...(predecessor ? { predecessor: () => predecessor } : {}),
    idleTtlMs: 60_000,
    maxProcesses: 1,
    multiplex,
    createClient: () => {
      if (initializedClient)
        return new Proxy(initializedClient, {
          get(target, key) {
            if (key === 'initialize') return async () => {};
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      return {
        isAlive: true,
        isCwdIntact: true,
        initialize: async () => {},
        close: async () => {},
        setSessionPermissionHandler() {},
        isSessionSafeForReuse: () => true,
        hasPromptFinalResponse: () => true,
        ...client,
      };
    },
  });
  const provider = createAcpStdioSessionProvider({
    config,
    acpConfig: () => acpConfig,
    projectRoot,
    model,
    sessionModel: model,
    lifetime: lifetime.signal,
    leases,
    assertCurrent,
  });
  const bridge = new AgentSessionBridgeService({
    catId: config.id,
    provider,
    metadata: { provider: config.provider ?? config.clientId, model },
    passHostOptions: true,
    resolveHostSession: (options) => ({
      sessionId: options?.hostSessionId ?? options?.sessionId ?? options?.invocationId ?? randomUUID(),
      resumeNativeSessionId: options?.sessionId,
    }),
  });
  // Same composition as the configured member: one vendor request leases the same
  // session pool, and both the turn and the compact pass the same currentness check.
  const requestNativeCompaction = nativeCompaction
    ? createMcodeNativeCompaction({ pool: leases, lifetime: lifetime.signal, projectRoot, assertCurrent })
    : undefined;
  const generation = randomUUID();
  return {
    provider,
    leases,
    implementationSnapshot: () => ({ key: 'builtin:acp', clientId: config.clientId, generation }),
    getMetrics: leases.getMetrics,
    contextCapability: requestNativeCompaction
      ? () => ({ ...provider.contextCapability(), nativeCompressionControl: true })
      : provider.contextCapability,
    ...(requestNativeCompaction && { requestNativeCompaction }),
    captureInvocationOptions: provider.captureInvocationOptions,
    invoke: (prompt, options) => bridge.invoke(prompt, { invocationId: randomUUID(), ...options }),
    async stop() {
      lifetime.abort();
      await leases.stop();
    },
  };
}
