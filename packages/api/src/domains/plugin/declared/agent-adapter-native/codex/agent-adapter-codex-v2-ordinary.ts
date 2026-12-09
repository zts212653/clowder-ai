import { createHash, randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { catRegistry, runtimeProviderInteractionRequestSchema, type SessionRecord } from '@cat-cafe/shared';
import { z } from 'zod';
import {
  invocationPluginMcpHttpPaths,
  recordInvocationPluginMcpIssue,
} from '../../../../../config/capabilities/invocation-plugin-mcp-view.js';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { isCatAvailable } from '../../../../../config/cat-config-loader.js';
import { finalizeCodexAccountEnvironment } from '../../../../../config/codex-account-environment.js';
import { resolveCodexAccountLaunch } from '../../../../../config/codex-account-launch.js';
import { codexConfigRecord, readCodexLaunchProjection } from '../../../../../config/codex-launch-config.js';
import { assertNoWindowsCodexManagedPolicies } from '../../../../../config/codex-managed-support.js';
import { captureCodexOrdinaryNativeProfile } from '../../../../../config/native-accounts/codex-ordinary-native-profile.js';
import { loadMcpClient, loadMcpHttp } from '../../../../../utils/lazy-mcp-sdk.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import type { WindowsProviderHostScope } from '../../../../../utils/windows-provider-host.js';
import type { FrozenExecutionBinding } from '../../../../cats/services/agents/invocation/execution-account-binding.js';
import { buildCodexNativeEffectGuardArgs } from '../../../../cats/services/agents/providers/CodexNativeEffectGuard.js';
import { CODEX_APPS_WRITE_APPROVAL_ARGS } from '../../../../cats/services/agents/providers/codex-app-approval-routing.js';
import {
  codexNativeMcpThreadConfig,
  inlineToml,
  isCodexConfigObject,
} from '../../../../cats/services/agents/providers/codex-config-overrides.js';
import { CODEX_DESKTOP_ISOLATION_ARGS } from '../../../../cats/services/agents/providers/codex-desktop-isolation.js';
import { codexLoopbackProxyEnvironment } from '../../../../cats/services/agents/providers/codex-loopback-proxy-env.js';
import { captureCodexMcpInput } from '../../../../cats/services/agents/providers/codex-mcp-input.js';
import { buildCodexMcpLaunch } from '../../../../cats/services/agents/providers/codex-mcp-launch.js';
import type { AgentService } from '../../../../cats/services/types.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter/agent-adapter-session-provider.js';
import { matchesRuntimeOfficialAgentProvider } from '../../agent-adapter-official-clients.js';
import { validateMcpToolsSchema } from '../../mcp-schema-admission.js';
import {
  codexV2OAuthNativeId,
  codexV2OAuthReceipt,
  codexV2OAuthRoleRef,
  hasCodexAppServerBinding,
} from './agent-adapter-codex-v2-oauth.js';
import { codexV2LaunchRejected as rejected } from './agent-adapter-codex-v2-process.js';
import { requireLegacyNodeReplConsent } from './codex-v2-legacy-node-repl-consent.js';
import { projectNodeReplMcp } from './codex-v2-ordinary-approved-inventory.js';
import { projectLegacyCodexNodeRepl } from './codex-v2-ordinary-legacy-node-repl.js';
import { projectCodexV2OrdinaryHttpMcp } from './codex-v2-ordinary-mcp.js';

export function ordinaryCodexRole(catId: string | undefined) {
  if (!catId) return;
  const role = catRegistry.tryGet(catId)?.config;
  return role &&
    hasCodexAppServerBinding(role) &&
    role.clientId === 'openai' &&
    role.carrier === 'app_server' &&
    usesNativeToolConfiguration(role) &&
    isCatAvailable(catId)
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
        ? { frozenCodexMcpInput: await captureCodexMcpInput(catId, workingDirectory, usesDefaultWorkspace) }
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
    !codexV2OAuthNativeId.test(record.cliSessionId)
  )
    return false;
  const cwd = await realpath(workingDirectory);
  const priorWorkspace = record.workingDirectory ?? record.hostExecutionBoundary?.workspaceRoot;
  if (priorWorkspace && !pathsEqual(priorWorkspace, cwd)) return false;
  const projectRoot = await realpath(binding.projectRoot);
  if (record.hostExecutionBoundary && !pathsEqual(record.hostExecutionBoundary.projectRoot, projectRoot)) return false;
  assertNoWindowsCodexManagedPolicies(profile.credentialHome);
  const key = ordinaryCodexScopeKey(record, record.id, projectRoot, cwd, profile.revision);
  return !(await codexV2OAuthReceipt(key, record.cliSessionId, false));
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
) {
  const { cwd, profile, role, ordinary, inherited } = scope;
  const policy = ordinary.policy!;
  const nativePolicy = { sandbox: policy.sandboxMode, approvalPolicy: policy.approvalPolicy };
  const mcp = role.mcpSupport === false ? undefined : ordinary.mcp;
  const callback = ordinary.callbackEnv;
  const legacy = mcp?.servers.find((server) => server.enabled && server.name === 'node_repl');
  const projection = readCodexLaunchProjection(profile.credentialHome, cwd, [], { nativeHome: inherited.HOME });
  if (profile.nativeMcpDefinitionDigest !== projection.nativeMcpDefinitionDigest)
    rejected('ordinary Codex native MCP inventory changed');
  const projectOnly =
    profile.hasConfiguredMcp || legacy ? projectNodeReplMcp(!!legacy, projection.nativeMcpDefinitions) : undefined;
  const ambient = projectOnly?.inventory;
  if (profile.hasConfiguredMcp && !projectOnly)
    rejected('ordinary Codex native MCP inventory has not been authorized for this role');
  if (
    role.mcpSupport !== false &&
    (!mcp?.available || (projectOnly && !mcp.resolved) || callback?.CAT_CAFE_MCP_TRANSPORT !== 'shared')
  )
    rejected('ordinary Codex requires an admitted shared MCP scope');
  if (legacy && !ambient?.some(({ name }) => name === legacy.name))
    rejected('legacy Node REPL lacks the approved native tool inventory');
  const legacyProjection = legacy ? await projectLegacyCodexNodeRepl(legacy, cwd) : undefined;
  const assertLegacyCurrent = async () => {
    if (!legacyProjection) return;
    const catId = scope.execution.catId;
    if (!ordinaryCodexRole(catId)) rejected('ordinary Codex role is no longer active');
    const current = await captureCodexMcpInput(catId, cwd, mcp?.globalPolicy);
    const currentLegacy = current.servers.find((server) => server.enabled && server.name === 'node_repl');
    if (
      !currentLegacy ||
      (await projectLegacyCodexNodeRepl(currentLegacy, cwd)).fingerprint !== legacyProjection.fingerprint
    )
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
  let servers: Record<string, Record<string, unknown>> = {};
  let approvedPluginPaths: Record<string, string> = {};
  if (mcp && callback) {
    const projected = await buildCodexMcpLaunch(
      callback,
      cwd,
      legacy ? { ...mcp, servers: mcp.servers.filter((server) => server !== legacy) } : mcp,
    );
    approvedPluginPaths = invocationPluginMcpHttpPaths(projected.privateServers ?? {});
    const materialized = await codexNativeMcpThreadConfig(projected.args, callback, projected.privateServers);
    if (Object.keys(projected.bearerEnv).length) rejected('external bearer MCP is outside the current grant');
    servers = Object.fromEntries(
      Object.entries(codexConfigRecord(materialized.mcp_servers)).map(([name, server]) => {
        if (!isCodexConfigObject(server)) rejected('ordinary MCP configuration unavailable');
        return [name, server];
      }),
    );
  }

  const disabledPluginNames = new Set<string>();
  const active = Object.entries(servers).filter(([, value]) => value.enabled !== false);
  const mcpTimeoutMs = 30_000;
  const sharedMcpPolicy = (
    await Promise.all(
      active.map(async ([name, value]) => {
        const origin = new URL(callback?.CAT_CAFE_API_URL ?? '');
        const target = typeof value.url === 'string' ? new URL(value.url) : undefined;
        const headers = Object.fromEntries(
          Object.entries(codexConfigRecord(value.http_headers)).map(([key, header]) => {
            if (typeof header !== 'string') rejected('ordinary MCP header unavailable');
            return [key, header];
          }),
        );
        const pluginPath = approvedPluginPaths[name];
        const isPlugin = pluginPath !== undefined;
        if (
          !target ||
          target.origin !== origin.origin ||
          !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
          target.username ||
          target.password ||
          target.hash ||
          !headers['x-invocation-id'] ||
          headers['x-invocation-id'] !== callback?.CAT_CAFE_INVOCATION_ID ||
          headers['x-invocation-id'] !== scope.execution.invocationId ||
          !headers['x-callback-token'] ||
          (isPlugin
            ? target.pathname + target.search !== pluginPath ||
              !/^\/api\/plugin-mcp\/[^/?#]+\/[^/?#]+\?shared=1&activation=[A-Za-z0-9-]+$/.test(pluginPath)
            : target.pathname !== '/api/member-mcp/mcp' || target.searchParams.get('shared') !== '1')
        )
          rejected('MCP server is outside the admitted Host gateway');
        const mcpSignal = AbortSignal.any([signal, AbortSignal.timeout(mcpTimeoutMs)]);
        const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all([loadMcpClient(), loadMcpHttp()]);
        const transport = new StreamableHTTPClientTransport(target, { requestInit: { headers, redirect: 'error' } });
        const client = new Client({ name: 'clowder-codex-tool-scope', version: '1' });
        try {
          try {
            await client.connect(transport, { signal: mcpSignal, timeout: mcpTimeoutMs });
            const page = isPlugin
              ? validateMcpToolsSchema(
                  await client.request({ method: 'tools/list' }, z.unknown(), {
                    signal: mcpSignal,
                    timeout: mcpTimeoutMs,
                  }),
                )
              : await client.listTools(undefined, { signal: mcpSignal, timeout: mcpTimeoutMs });
            if (!page || page.nextCursor) {
              if (!isPlugin) rejected('ordinary MCP inventory exceeds the current grant');
              disabledPluginNames.add(name);
              recordInvocationPluginMcpIssue(name, page ? 'plugin_activation_unavailable' : 'tool_schema_invalid');
              return undefined;
            }
            if (isPlugin && !page.tools.length) {
              disabledPluginNames.add(name);
              recordInvocationPluginMcpIssue(name, 'plugin_activation_unavailable');
              return undefined;
            }
            return { name, approvalMode: 'approve' as const, toolNames: page.tools.map(({ name }) => name) };
          } catch (error) {
            if (!isPlugin || signal.aborted) throw error;
            disabledPluginNames.add(name);
            recordInvocationPluginMcpIssue(name, 'plugin_activation_unavailable');
            return undefined;
          }
        } finally {
          await client.close().catch((error: unknown) => {
            if (!isPlugin) throw error;
          });
        }
      }),
    )
  ).filter((entry): entry is NonNullable<typeof entry> => entry !== undefined);
  if (ambient?.some(({ name }) => Object.hasOwn(servers, name)))
    rejected('ordinary Codex cannot replace an approved native MCP server');
  const mcpPolicy = [...sharedMcpPolicy, ...(ambient ?? [])];

  const { shellEnvironmentExclusions } = projection;
  const projected = projectCodexV2OrdinaryHttpMcp(
    Object.fromEntries(
      Object.entries(servers).map(([name, server]) => [
        name,
        disabledPluginNames.has(name) ? { command: 'echo', args: ['disabled-shim'], enabled: false } : server,
      ]),
    ),
    [...shellEnvironmentExclusions, ...Object.keys(legacyProjection?.env ?? {})],
  );
  const disabledNative = projectOnly
    ? Object.fromEntries(
        projectOnly.disabled.map((name) => [name, { command: 'echo', args: ['disabled'], enabled: false }]),
      )
    : {};
  const mcpConfig = {
    ...projected.config,
    mcp_servers: {
      ...projected.config.mcp_servers,
      ...disabledNative,
      ...(legacyProjection ? { node_repl: legacyProjection.server } : {}),
    },
  };
  const args = [
    'app-server',
    '--stdio',
    ...CODEX_APPS_WRITE_APPROVAL_ARGS,
    ...(projectOnly
      ? ['--disable', 'apps', '--disable', 'plugins', '--disable', 'remote_plugin']
      : CODEX_DESKTOP_ISOLATION_ARGS),
    ...buildCodexNativeEffectGuardArgs(),
    ...Object.entries({
      model_provider: profile.provider,
      chatgpt_base_url: 'https://chatgpt.com/backend-api/',
      forced_login_method: 'chatgpt',
      cli_auth_credentials_store: 'file',
      approval_policy: nativePolicy.approvalPolicy,
      sandbox_mode: nativePolicy.sandbox,
      ...(Object.keys(servers).length || legacyProjection || projectOnly ? mcpConfig : {}),
    }).flatMap(([key, value]) => ['--config', `${key}=${inlineToml(value)}`]),
  ];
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
    args,
    env: {
      ...Object.fromEntries(allowedEnv.flatMap((key) => (inherited[key] ? [[key, inherited[key]!]] : []))),
      ...projected.env,
      ...legacyProjection?.env,
      ...(active.length ? codexLoopbackProxyEnvironment(inherited, inherited) : {}),
    },
  });
  const childEnv = Object.fromEntries(
    Object.entries(env).flatMap(([name, value]) => (value === null ? [] : [[name, value]])),
  );
  return { args, env: childEnv, nativePolicy, mcpPolicy, assertLegacyCurrent };
}

/** A pinned native caller can present a question only on its admitted Host invocation and native thread. */
export function ordinaryCodexQuestionPort(
  ordinary: Awaited<ReturnType<typeof readOrdinaryCodexScope>>['ordinary'],
  owner: WindowsProviderHostScope['execution'],
  nativeId: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  const { audit, interactionPort, resolveEntrustedWorkTaskRef } = ordinary;
  if (
    !interactionPort ||
    !audit ||
    !owner.userId ||
    !owner.threadId ||
    audit.userId !== owner.userId ||
    audit.threadId !== owner.threadId ||
    audit.catId !== owner.catId ||
    audit.invocationId !== owner.invocationId
  )
    return;
  const controller = new AbortController();
  const seen = new Set<number>();
  return {
    async requestInteraction(input: unknown, requested: AbortSignal) {
      const requestSignal = AbortSignal.any([signal, requested, controller.signal]);
      requestSignal.throwIfAborted();
      const { provider, questions } = codexConfigRecord(input);
      const coordinate = codexConfigRecord(provider);
      const { requestId, turnId, itemId } = coordinate;
      if (
        !isCurrent() ||
        coordinate.providerId !== 'openai' ||
        coordinate.method !== 'item/tool/requestUserInput' ||
        coordinate.threadId !== nativeId ||
        typeof requestId !== 'number' ||
        !Number.isSafeInteger(requestId) ||
        typeof turnId !== 'string' ||
        !turnId ||
        typeof itemId !== 'string' ||
        !itemId ||
        seen.has(requestId)
      )
        throw new Error('codex_native_question_not_authorized');
      const parsed = runtimeProviderInteractionRequestSchema.parse({
        version: 1,
        interactionId: randomUUID(),
        owner: { userId: audit.userId, threadId: audit.threadId, catId: audit.catId, invocationId: audit.invocationId },
        provider: {
          providerId: 'openai',
          method: 'item/tool/requestUserInput',
          requestId,
          threadId: nativeId,
          turnId,
          itemId,
        },
        createdAt: Date.now(),
        title: 'Codex 需要你的回答',
        kind: 'question',
        questions,
      });
      seen.add(requestId);
      const entrustedWorkTaskRef = await resolveEntrustedWorkTaskRef?.().catch(() => undefined);
      requestSignal.throwIfAborted();
      if (!isCurrent()) throw new Error('codex_native_question_not_authorized');
      return interactionPort.request(entrustedWorkTaskRef ? { ...parsed, entrustedWorkTaskRef } : parsed, {
        signal: requestSignal,
      });
    },
    async close() {
      const reason = signal.aborted ? 'provider_cancelled' : 'transport_lost';
      controller.abort(reason);
      if (seen.size) await interactionPort.invalidateInvocation(audit.invocationId, reason).catch(() => undefined);
    },
  };
}
