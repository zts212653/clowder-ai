import { createHash } from 'node:crypto';
import type { DshConnectionCheckFact, DshConnectionCheckView } from '@cat-cafe/shared';
import { isDshLauncher } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  type InvocationPluginMcpView,
  invocationPluginMcpIssues,
  withInvocationPluginMcpView,
} from '../config/capabilities/invocation-plugin-mcp-view.js';
import { RedisDshMemberConnectionCheckStore } from '../domains/cats/services/stores/redis/RedisDshMemberConnectionCheckStore.js';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { isTrustedLocalConsoleRequest } from '../utils/loopback-request.js';
import { requirePrivilegedRouteOwner } from '../utils/privileged-route-guard.js';
import type { RunDshConnectionDiagnostic } from './agent-adapters/dsh-connection-diagnostic.js';
import {
  type DshConnectionGenerationDetail,
  hasDshConnectionGenerationReader,
  resolveDshConnectionGeneration,
} from './agent-adapters/dsh-connection-generation.js';

interface DshConnectionTarget {
  configurationRevision: string;
  effectiveFingerprint: string;
  toolManifestHash: string;
  toolIssues?: DshConnectionCheckFact['toolIssues'];
  run: () => Promise<{ outcome: 'passed' | 'partial' | 'failed' | 'unknown'; reasonCode?: string }>;
}
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function dshConnectionFailureReason(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  const detail = error instanceof Error && 'data' in error ? JSON.stringify(error.data) : '';
  const diagnostic = `${message}\n${detail ?? ''}`;
  if (/Invalid schema for function|is not a \\?"regex\\?"/i.test(diagnostic)) return 'tool_schema_rejected';
  if (/dsh_desktop_auth_read_only|Credential store modify failed/.test(diagnostic))
    return 'dsh_setup_auth_refresh_required';
  if (message === 'session_implementation_unavailable') return 'dsh_setup_adapter_unbound';
  return /^dsh_[a-z_]+$/.test(message) ? message : 'check_result_unknown';
}

async function resolveDshConnectionTarget(
  catId: string,
  root: string,
  owner: string,
  options: {
    runConnection?: RunDshConnectionDiagnostic;
    readConnectionGeneration?: () => Promise<string | undefined>;
    readConnectionGenerationDetail?: () => Promise<DshConnectionGenerationDetail>;
  },
): Promise<DshConnectionTarget> {
  const resolvedGeneration = await resolveDshConnectionGeneration(options);
  if (hasDshConnectionGenerationReader(options) && !resolvedGeneration?.generation)
    throw Error(resolvedGeneration?.code ?? 'dsh_setup_adapter_unbound');
  const generation = resolvedGeneration?.generation;
  const runConnection = options.runConnection;
  if (!runConnection) throw Error('dsh_setup_unavailable');
  const assertCurrent = async () => {
    if (!hasDshConnectionGenerationReader(options)) return;
    const current = await resolveDshConnectionGeneration(options);
    if (current?.generation !== generation) throw Error('dsh_setup_changed');
  };
  const [
    { getResolvedCats },
    { getRegisteredAcpConfig },
    { resolveMemberEnvironment },
    { memberConfigurationRevision },
    { captureAcpMcpSources },
    { materializeSessionMcpServers },
    { readDshCheckBinding, createDshCheckLaunch },
    { readDshDesktopSetup },
    { readDshToolManifest, dshDefinitionOnlyServers },
  ] = await Promise.all([
    import('../config/resolved-cats.js'),
    import('../config/cat-config-loader.js'),
    import('../config/member-environment.js'),
    import('../config/member-config-revision.js'),
    import('../config/capabilities/agent-mcp/acp-mcp-source.js'),
    import('../config/capabilities/agent-mcp/acp-mcp-materialization.js'),
    import('./dsh-check-launch.js'),
    import('./dsh-desktop-setup.js'),
    import('./dsh-tool-manifest.js'),
  ]);
  const config = getResolvedCats(root)[catId];
  const acp = getRegisteredAcpConfig(catId, root);
  if (!config || !acp || acp.transport === 'httpstream' || !isDshLauncher(acp.command, acp.startupArgs))
    throw Error('dsh_setup_custom_startup');
  const binding = readDshCheckBinding({
    command: acp.command,
    args: acp.startupArgs,
    cwd: root,
    env: resolveMemberEnvironment(config.env),
  });
  const source = await readDshDesktopSetup(binding.source);
  const servers = await captureAcpMcpSources({
    projectRoot: root,
    userProjectRoot: root,
    catId,
    mcpSupport: config.mcpSupport !== false,
    mcpWhitelist: acp.mcpWhitelist ?? [],
  });
  const toolIssues = config.mcpSupport !== false ? invocationPluginMcpIssues(acp.mcpWhitelist) : [];
  // Binding removes inherited invocation credentials. A check never borrows the
  // current author's turn or gains a business tools/call forwarding path.
  const admitted = await materializeSessionMcpServers(servers, { CAT_CAFE_USER_ID: owner, CAT_CAFE_CAT_ID: catId });
  const manifest = await readDshToolManifest(admitted, root);
  const effort = config.cli?.effort?.trim() || undefined;
  const model = config.defaultModel || JSON.stringify([binding.route.provider, binding.route.model]);
  const configurationRevision = memberConfigurationRevision(root, catId);
  if (!configurationRevision) throw Error('dsh_setup_changed');
  return {
    configurationRevision,
    effectiveFingerprint: digest([binding.launch, binding.patchText, model, effort, source.state.revision, generation]),
    toolManifestHash: toolIssues.length ? digest([manifest.hash, toolIssues]) : manifest.hash,
    ...(toolIssues.length ? { toolIssues } : {}),
    run: async () => {
      const { dshSetupBootstrap } = await import('./dsh-setup-launch.js');
      const privateParent =
        process.platform === 'win32' && process.env.CAT_CAFE_DSH_ACP_BOOTSTRAP_ROOT
          ? dshSetupBootstrap(binding.launch).verifyCwd()
          : undefined;
      const isolated = createDshCheckLaunch(binding, privateParent);
      try {
        await assertCurrent();
        const result = await runConnection({
          launch: isolated.launch,
          workspace: root,
          preferences: { model, effort },
          servers: dshDefinitionOnlyServers(manifest, isolated.directory),
          check: 'member',
          signal: AbortSignal.timeout(60_000),
          assertCurrent,
        });
        return result.outcome === 'passed' ? { outcome: 'passed' } : result;
      } catch (error) {
        return { outcome: 'failed', reasonCode: dshConnectionFailureReason(error) };
      } finally {
        isolated.close();
      }
    },
  };
}

/** Persistence is optional infrastructure, never a reason to undo member saving. */
export function registerDshMemberConnectionChecks(
  app: FastifyInstance,
  options: {
    redis?: RedisClient;
    store?: RedisDshMemberConnectionCheckStore;
    resolvePluginMcpView?: () => Promise<InvocationPluginMcpView | undefined>;
    runConnection?: RunDshConnectionDiagnostic;
    readConnectionGeneration?: () => Promise<string | undefined>;
    readConnectionGenerationDetail?: () => Promise<DshConnectionGenerationDetail>;
    resolveTarget?: (catId: string, root: string, owner: string) => Promise<DshConnectionTarget>;
  } = {},
) {
  const store = options.store ?? (options.redis ? new RedisDshMemberConnectionCheckStore(options.redis) : undefined);
  const resolveTarget = async (catId: string, root: string, owner: string) => {
    const view = await options.resolvePluginMcpView?.();
    const target = await withInvocationPluginMcpView(
      () =>
        options.resolveTarget
          ? options.resolveTarget(catId, root, owner)
          : resolveDshConnectionTarget(catId, root, owner, options),
      view,
      { kind: 'member', projectRoot: root, memberCatId: catId },
    );
    if (view?.isCurrent?.() === false) throw Error('dsh_setup_changed');
    return target;
  };
  const active = new Map<string, { attemptId: string; promise: Promise<DshConnectionCheckView> }>();
  const activityKey = (scope: string, target: Pick<DshConnectionTarget, 'effectiveFingerprint' | 'toolManifestHash'>) =>
    JSON.stringify([scope, target.effectiveFingerprint, target.toolManifestHash]);
  const body = z
    .object({ attemptId: z.string().uuid(), expectedRevision: z.string().min(1).max(160).optional() })
    .strict();
  const current = (
    scope: string,
    fact: DshConnectionCheckFact | null,
    target: DshConnectionTarget,
  ): DshConnectionCheckView => {
    const tools = target.toolIssues?.length ? { toolIssues: target.toolIssues } : {};
    if (!fact) return { state: 'unchecked', ...tools };
    if (fact.effectiveFingerprint !== target.effectiveFingerprint || fact.toolManifestHash !== target.toolManifestHash)
      return { state: 'stale', fact, reasonCode: 'check_configuration_changed', ...tools };
    if (fact.phase === 'started')
      return {
        state: active.get(activityKey(scope, fact))?.attemptId === fact.attemptId ? 'checking' : 'unknown',
        fact,
        reasonCode: 'check_result_unknown',
        ...tools,
      };
    return {
      state: fact.outcome ?? 'unknown',
      fact,
      ...(fact.reasonCode ? { reasonCode: fact.reasonCode } : {}),
      ...tools,
    };
  };
  app.route<{ Params: { id: string } }>({
    method: ['GET', 'POST'],
    url: '/api/cats/:id/connection-check',
    handler: async (request, reply) => {
      if (!isTrustedLocalConsoleRequest(request)) return reply.code(403).send({ error: 'dsh_setup_local_only' });
      const identity = requirePrivilegedRouteOwner(request, reply, { surface: 'DSH connection check' });
      if (!identity.ok) return identity.response;
      const input = request.method === 'POST' ? body.safeParse(request.body) : undefined;
      if (input && !input.success) return reply.code(400).send({ error: 'dsh_setup_invalid_request' });
      if (!store) return { state: 'unknown', reasonCode: 'check_store_unavailable' } satisfies DshConnectionCheckView;
      const root = resolveActiveProjectRoot(),
        catId = request.params.id;
      const scope = digest([identity.userId, root, catId]);
      try {
        const target = await resolveTarget(catId, root, identity.userId);
        if (!input?.success) return current(scope, await store.latest(scope), target);
        if (input.data.expectedRevision && input.data.expectedRevision !== target.configurationRevision)
          return reply.code(409).send({ state: 'stale', reasonCode: 'dsh_setup_changed' });
        const previous = await store.attempt(scope, input.data.attemptId);
        if (previous) {
          const live = active.get(activityKey(scope, previous));
          return live?.attemptId === previous.attemptId ? live.promise : current(scope, previous, target);
        }
        const key = activityKey(scope, target);
        const running = active.get(key);
        if (running) return running.promise;
        const fact: DshConnectionCheckFact = {
          catId,
          attemptId: input.data.attemptId,
          effectiveFingerprint: target.effectiveFingerprint,
          toolManifestHash: target.toolManifestHash,
          ...(target.toolIssues?.length ? { toolIssues: target.toolIssues } : {}),
          phase: 'started',
          startedAt: Date.now(),
        };
        const promise = (async (): Promise<DshConnectionCheckView> => {
          if (!(await store.start(scope, fact)))
            return current(scope, await store.attempt(scope, fact.attemptId), target);
          const result = await target
            .run()
            .catch((error) => ({ outcome: 'failed' as const, reasonCode: dshConnectionFailureReason(error) }));
          const finished = { ...fact, phase: 'terminal' as const, ...result, finishedAt: Date.now() };
          await store.finish(scope, finished);
          return current(scope, finished, target);
        })();
        active.set(key, { attemptId: fact.attemptId, promise });
        try {
          return await promise;
        } finally {
          active.delete(key);
        }
      } catch (error) {
        return { state: 'unknown', reasonCode: dshConnectionFailureReason(error) } satisfies DshConnectionCheckView;
      }
    },
  });
}
