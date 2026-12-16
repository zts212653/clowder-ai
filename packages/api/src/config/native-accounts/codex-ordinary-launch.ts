import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { catRegistry, type SessionRecord } from '@cat-cafe/shared';
import type { FrozenExecutionBinding } from '../../domains/cats/services/agents/invocation/execution-account-binding.js';
import type { OpenSessionInput } from '../../domains/cats/services/agents/session-contract/types.js';
import type { AgentService } from '../../domains/cats/services/types.js';
import {
  readAgentAssetPaths,
  refuseAgentLaunch as rejected,
} from '../../domains/plugin/declared/agent-adapter/launch/agent-launch-gatekeeper.js';
import { agentNativeEffectScripts } from '../../domains/plugin/declared/agent-adapter/launch/agent-native-effect-scripts.js';
import {
  codexV2OAuthRoleRef,
  hasCodexAppServerBinding,
  matchesRuntimeOfficialAgentProvider,
} from '../../domains/plugin/declared/agent-adapter-official-clients.js';
import type { AgentAdapterV2HostContext } from '../../domains/plugin/declared/agent-adapter-session-provider.js';
import { requireLegacyNodeReplConsent } from '../../domains/runtime-interaction/codex-node-repl-migration-consent.js';
import { loopbackProxyEnvironment } from '../../utils/native-cli/loopback-proxy-environment.js';
import { pathsEqual } from '../../utils/project-path.js';
import type { WindowsProviderHostScope } from '../../utils/windows-provider-host.js';
import { prepareMemberSharedHttpMcp } from '../capabilities/agent-mcp/native-member-mcp-sources.js';
import { captureNativeMemberMcp } from '../capabilities/agent-mcp/resolved-member-mcp.js';
import { usesNativeToolConfiguration } from '../cat-account-binding.js';
import { isCatAvailable } from '../cat-config-loader.js';
import { finalizeCodexAccountEnvironment } from '../codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../codex-account-launch.js';
import { readCodexLaunchProjection } from '../codex-launch-config.js';
import { assertNoWindowsCodexManagedPolicies } from '../codex-managed-support.js';
import { admitCodexNativeRepl } from '../codex-native-repl-admission.js';
import { codexV2OAuthBindings, isCodexAppServerNativeId } from './codex-app-server-history-owner.js';
import { captureCodexOrdinaryNativeProfile } from './codex-ordinary-native-profile.js';

export function ordinaryCodexRole(catId: string | undefined) {
  if (!catId) return;
  const role = catRegistry.tryGet(catId)?.config;
  return role && hasCodexAppServerBinding(role) && usesNativeToolConfiguration(role) && isCatAvailable(catId)
    ? role
    : undefined;
}

export function captureOrdinaryCodexOptions(
  catId: string,
  capabilities: { watcher: boolean; liveCompanion: boolean; memoryCuration: boolean },
): AgentService['captureInvocationOptions'] {
  if (!ordinaryCodexRole(catId)) return;
  return async ({
    workingDirectory,
    usesDefaultWorkspace,
    accountRef,
    accountEnv,
    toolExecutionPolicy,
    memoryCuration,
    mcpSupport,
    liveCompanion,
    signal,
  }) => {
    const watcher =
      capabilities.watcher &&
      (toolExecutionPolicy?.mode === 'watcher' || toolExecutionPolicy?.mode === 'watcher_panel');
    const curation =
      capabilities.memoryCuration &&
      (memoryCuration === 'summarize' || memoryCuration === 'recall') &&
      toolExecutionPolicy?.mode === 'read_only' &&
      mcpSupport === false;
    if (
      !ordinaryCodexRole(catId) ||
      !workingDirectory ||
      accountRef ||
      (memoryCuration ? !curation : toolExecutionPolicy && !watcher) ||
      (liveCompanion && (!capabilities.liveCompanion || watcher || curation))
    )
      rejected('ordinary Codex role coordinates unavailable');
    const codexOrdinaryNativeProfile = captureCodexOrdinaryNativeProfile(workingDirectory, {
      ...process.env,
      ...accountEnv,
    });
    signal?.throwIfAborted();
    return {
      codexOrdinaryNativeProfile,
      ...(!liveCompanion && !watcher && mcpSupport !== false
        ? { frozenCodexMcpInput: await captureNativeMemberMcp(catId, workingDirectory, usesDefaultWorkspace) }
        : {}),
    };
  };
}

function ordinaryCodexScopeKey(
  owner: { userId: string; threadId: string; catId: string },
  durableSessionId: string,
  projectRoot: string,
  cwd: string,
  profileRevision: string,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'ordinary-codex',
        owner.userId,
        owner.threadId,
        owner.catId,
        durableSessionId,
        projectRoot,
        cwd,
        profileRevision,
      ]),
    )
    .digest('hex');
}

/** Local preview only. A missing receipt permits Host context recovery, never authorizes a native UUID. */
export async function canRecoverOrdinaryCodexHistory(record: SessionRecord, binding: FrozenExecutionBinding) {
  // Only the registered ordinary native transport can contribute this captured profile.
  const profile = binding.providerOptions?.codexOrdinaryNativeProfile;
  const { workingDirectory } = binding.workspace;
  if (
    !workingDirectory ||
    !profile ||
    binding.executionAccount ||
    !matchesRuntimeOfficialAgentProvider(binding.implementation?.key, codexV2OAuthRoleRef) ||
    !ordinaryCodexRole(record.catId) ||
    !record.cliSessionId ||
    !isCodexAppServerNativeId(record.cliSessionId)
  )
    return false;
  const cwd = await realpath(workingDirectory);
  const priorWorkspace = record.workingDirectory ?? record.hostExecutionBoundary?.workspaceRoot;
  if (priorWorkspace && !pathsEqual(priorWorkspace, cwd)) return false;
  const projectRoot = await realpath(binding.projectRoot);
  if (record.hostExecutionBoundary && !pathsEqual(record.hostExecutionBoundary.projectRoot, projectRoot)) return false;
  assertNoWindowsCodexManagedPolicies(profile.credentialHome);
  const key = ordinaryCodexScopeKey(record, record.id, projectRoot, cwd, profile.revision);
  return !(await codexV2OAuthBindings.inspect(key, record.cliSessionId));
}

export async function readOrdinaryCodexScope(
  context: AgentAdapterV2HostContext | undefined,
  job: WindowsProviderHostScope,
) {
  const launch = context?.nativeLaunch;
  const ordinary = launch?.codexOrdinary;
  if (
    !ordinary?.policy ||
    !launch?.durableSessionId ||
    !launch.workingDirectory ||
    !launch.projectRoot ||
    launch.workingDirectory !== context?.cwd ||
    context.executionAccount ||
    context.toolExecutionPolicy ||
    launch.unsupportedFeatures ||
    job.execution.invocationId !== context.invocationId ||
    job.execution.catId !== launch.catId ||
    !job.execution.userId ||
    !job.execution.threadId
  )
    rejected('ordinary Codex execution coordinates unavailable');
  const role = ordinaryCodexRole(launch.catId);
  if (!role) rejected('ordinary Codex role is no longer active');
  const cwd = await realpath(launch.workingDirectory);
  const inherited = { ...process.env, ...context.accountEnv };
  const profile = captureCodexOrdinaryNativeProfile(cwd, inherited);
  if (profile.revision !== ordinary.profile.revision) rejected('ordinary Codex login or native MCP scope changed');
  assertNoWindowsCodexManagedPolicies(profile.credentialHome);
  const projectRoot = await realpath(launch.projectRoot);
  const key = ordinaryCodexScopeKey(
    { userId: job.execution.userId, threadId: job.execution.threadId, catId: launch.catId },
    launch.durableSessionId,
    projectRoot,
    cwd,
    profile.revision,
  );
  return {
    key,
    cwd,
    ordinary,
    role,
    profile,
    inherited,
    projectRoot,
    execution: job.execution,
    beforeProviderLaunch: launch.beforeProviderLaunch,
  };
}

export async function planOrdinaryCodexProcess(
  scope: Awaited<ReturnType<typeof readOrdinaryCodexScope>>,
  signal: AbortSignal,
  packageRoot?: string,
) {
  const { cwd, profile, role, ordinary, inherited } = scope;
  const policy = ordinary.policy!;
  const nativePolicy = { sandbox: policy.sandboxMode, approvalPolicy: policy.approvalPolicy };
  const mcp = role.mcpSupport === false ? undefined : ordinary.mcp;
  const callback = ordinary.callbackEnv;
  const nodeRepl = mcp?.servers.find((server) => server.enabled && server.name === 'node_repl');
  const projection = readCodexLaunchProjection(profile.credentialHome, cwd, [], { nativeHome: inherited.HOME });
  if (profile.nativeMcpDefinitionDigest !== projection.nativeMcpDefinitionDigest)
    rejected('ordinary Codex native MCP inventory changed');
  // A passive native discovery is part of the ambient inventory. Only stored legacy configurations
  // are eligible for the separately verified, owner-approved migration path.
  const passiveNodeRepl =
    nodeRepl?.passiveCodexDiscovery &&
    projection.nativeMcpDefinitions.some(
      ({ name, verifiedDesktopNodeRepl }) => name === nodeRepl.name && verifiedDesktopNodeRepl,
    );
  const legacy = passiveNodeRepl ? undefined : nodeRepl;
  const nativeMcp =
    profile.hasConfiguredMcp || legacy
      ? { legacy: Boolean(legacy), definitions: projection.nativeMcpDefinitions }
      : undefined;
  if (
    role.mcpSupport !== false &&
    (!mcp?.available || (nativeMcp && !mcp.resolved) || callback?.CAT_CAFE_MCP_TRANSPORT !== 'shared')
  )
    rejected('ordinary Codex requires an admitted shared MCP scope');
  const legacyProjection = legacy
    ? await admitCodexNativeRepl(
        legacy,
        cwd,
        (await readAgentAssetPaths([{ id: 'nodeRepl', path: 'src/app-server/node-repl-helper.mjs' }], packageRoot))
          .nodeRepl,
      )
    : undefined;
  const assertLegacyCurrent = async () => {
    if (!legacyProjection) return;
    const catId = scope.execution.catId;
    if (!ordinaryCodexRole(catId)) rejected('ordinary Codex role is no longer active');
    const current = await captureNativeMemberMcp(catId, cwd, mcp?.globalPolicy);
    const currentLegacy = current.servers.find((server) => server.enabled && server.name === 'node_repl');
    if (!currentLegacy || !(await legacyProjection.isCurrent(currentLegacy)))
      rejected('the approved legacy Node REPL configuration changed before launch');
  };
  if (legacyProjection) {
    const { audit, interactionPort } = ordinary;
    const { execution, projectRoot } = scope;
    if (
      !audit ||
      audit.userId !== execution.userId ||
      audit.threadId !== execution.threadId ||
      audit.invocationId !== execution.invocationId ||
      audit.catId !== execution.catId
    )
      rejected('legacy Node REPL owner coordinates are unavailable');
    await requireLegacyNodeReplConsent({
      owner: { userId: audit.userId, threadId: audit.threadId, catId: audit.catId, invocationId: audit.invocationId },
      projectRoot,
      cwd,
      profileRevision: profile.revision,
      fingerprint: legacyProjection.fingerprint,
      binaryDigest: legacyProjection.binaryDigest,
      port: interactionPort,
      signal,
      assertCurrent: assertLegacyCurrent,
    });
  }
  const nativeServerNames = new Set(projection.nativeMcpServerNames);
  const {
    servers,
    policy: mcpPolicy,
    credentials,
  } = mcp?.available && callback
    ? await prepareMemberSharedHttpMcp(
        {
          ...mcp,
          // The native launch policy owns these names. A CLI observation cannot submit a second Host gateway launch.
          servers: mcp.servers.filter(
            (server) => server !== nodeRepl && !(server.memberNativeDiscovery && nativeServerNames.has(server.name)),
          ),
        },
        callback,
        scope.execution.invocationId,
        signal,
      )
    : { servers: {}, policy: [], credentials: [] };
  if (legacy && Object.hasOwn(servers, legacy.name))
    rejected('ordinary Codex cannot replace an approved native MCP server');
  const { shellEnvironmentExclusions } = projection;
  const recipe = {
    kind: 'ordinary',
    projectOnly: Boolean(nativeMcp),
    effectScripts: agentNativeEffectScripts(),
    settings: {
      approval_policy: nativePolicy.approvalPolicy,
      sandbox_mode: nativePolicy.sandbox,
    },
    ...((Object.keys(servers).length || nativeMcp) && {
      memberMcp: {
        servers,
        shellExclusions: shellEnvironmentExclusions,
        nativeMcp,
        legacy: legacyProjection?.recipe,
      },
    }),
  };
  const nativeLaunch = resolveCodexAccountLaunch(
    { id: 'codex-native-tool', authType: 'oauth', syntheticNative: true },
    { cwd, env: inherited, authMode: 'oauth' },
  );
  const allowedEnv = [
    'SystemRoot',
    'WINDIR',
    'ComSpec',
    'PATHEXT',
    'PATH',
    'ProgramData',
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'TMPDIR',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
  ];
  const env = finalizeCodexAccountEnvironment(nativeLaunch, {
    cwd,
    args: [],
    env: {
      ...Object.fromEntries(allowedEnv.flatMap((key) => (inherited[key] ? [[key, inherited[key]!]] : []))),
      ...legacyProjection?.env,
      ...(mcpPolicy.length ? loopbackProxyEnvironment(inherited, inherited) : {}),
    },
  });
  const childEnv = Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => (value === null ? [] : [[name, value]])),
  );
  return {
    args: [],
    recipe,
    env: childEnv,
    nativePolicy,
    nativeMcp,
    mcpPolicy,
    assertLegacyCurrent,
    credentials,
    secretEnvironment: legacyProjection && Object.keys(legacyProjection.env),
  };
}

/** Project the saved account and invocation settings into the current Host-owned launch. */
export function projectLegacyNativeLaunch(options: NonNullable<OpenSessionInput['hostOptions']>) {
  return {
    present: Boolean(options.codexAccountLaunch || options.codexOrdinaryNativeProfile),
    dedicated: Boolean(options.codexOrdinaryNativeProfile),
    hasFrozenMcp: Boolean(options.frozenCodexMcpInput),
    input: {
      descriptor: options.codexAccountLaunch,
      ...(options.codexLaunchPolicy ? { codexLaunchPolicy: options.codexLaunchPolicy } : {}),
      ...(options.codexOrdinaryNativeProfile
        ? {
            codexOrdinary: {
              profile: options.codexOrdinaryNativeProfile,
              explicitIdeate: options.routeIntent?.intent === 'ideate' && options.routeIntent.explicit,
              mcp: options.frozenCodexMcpInput,
              policy: options.codexLaunchPolicy,
              callbackEnv: options.callbackEnv,
              audit: options.auditContext,
              interactionPort: options.runtimeInteractionPort,
              resolveEntrustedWorkTaskRef: options.resolveEntrustedWorkTaskRef,
            },
          }
        : {}),
      credentialVersion: options.codexGatewayCredentialVersion,
      ...(options.codexImportedHistory ? { codexImportedHistory: options.codexImportedHistory } : {}),
      ...(options.codexOrdinaryNativeProfile && options.recoveryAnchor
        ? { recoveryAnchor: options.recoveryAnchor }
        : {}),
    },
  };
}
