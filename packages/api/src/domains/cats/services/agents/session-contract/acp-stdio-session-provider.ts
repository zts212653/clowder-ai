import { setTimeout as delay } from 'node:timers/promises';
import type { CatConfig } from '@cat-cafe/shared';
import {
  currentAcpMcpServers,
  materializeSessionMcpServers,
  supportsHttpMcpTransport,
} from '../../../../../config/capabilities/agent-mcp/acp-mcp-materialization.js';
import { captureAcpMcpSources } from '../../../../../config/capabilities/agent-mcp/acp-mcp-source.js';
import {
  bindSessionCredentialFile,
  isInvocationBoundMcpLaunch,
  prepareSessionCredentialFile,
  resolveSessionCredentialFile,
  writeSessionCredentialFile,
} from '../../../../../config/capabilities/agent-mcp/mcp-session-credentials.js';
import {
  captureInvocationPluginMcpCurrentness,
  invocationPluginMcpIssues,
} from '../../../../../config/capabilities/invocation-plugin-mcp-view.js';
import type { AcpVariantConfig } from '../../../../../config/cat-config-loader.js';
import { buildCliDiagnosticContext } from '../../../../../utils/cli-diagnostics.js';
import {
  type AgentAdapterSessionScope,
  createAgentAdapterSessionProvider,
  hostAcpUpdate,
} from '../../../../plugin/declared/agent-adapter-session-provider.js';
import type { AgentService, MessageMetadata, PreparedProviderRequestV1 } from '../../types.js';
import {
  type AcpClient,
  AcpProtocolError,
  AcpSessionCancelledError,
  AcpStreamIdleError,
  AcpTimeoutError,
} from '../providers/acp/AcpClient.js';
import { readAcpImageBlocks, withAcpImages } from '../providers/acp/acp-image-input.js';
import { AcpImageInputError } from '../providers/acp/acp-prompt-content.js';
import { AcpSessionBindingError } from '../providers/acp/active-session-cache.js';
import { AcpChildExitTimeout } from '../providers/acp/lifecycle/acp-child-shutdown.js';
import { createAcpPermissionHandler } from '../providers/acp/permissions/acp-permission-interaction.js';
import {
  applySessionConfiguration,
  captureNativeDefaults,
  defaultsForNativeResume,
  replayableSessionPreferences,
  reportedSessionModel,
  resolveSessionOption,
} from '../providers/acp/session-configuration.js';
import type { AcpMcpServer, AcpNewSessionResult } from '../providers/acp/types.js';
import { ExecutionAdmissionConflict } from '../registry/AgentServiceUnavailableError.js';
import { createAcpSessionState, flushAcpThinking, transformAcpEvent } from './acp-event-projection.js';
import { createAcpStdioLeases } from './acp-stdio-leases.js';
import { settlePendingAcpRecalls } from './acp-tool-projection.js';

type Pool = ReturnType<typeof createAcpStdioLeases>;
type Lease = Awaited<ReturnType<Pool['acquire']>>;
type Resume = { nativeSessionId: string; onUnavailable: 'fail' | 'start_new' };

const retryDelays = [2_000, 5_000, 15_000, 30_000, 60_000];

export function createAcpStdioSessionProvider({
  config,
  acpConfig,
  projectRoot,
  model,
  sessionModel,
  lifetime,
  leases,
  assertCurrent,
}: {
  config: CatConfig;
  acpConfig: () => AcpVariantConfig;
  projectRoot: string;
  model: string;
  sessionModel?: string;
  lifetime: AbortSignal;
  leases: Pool;
  assertCurrent: () => void;
}) {
  const sessions = new Map<
    string,
    {
      nativeId?: string;
      resume?: Resume;
      active?: { controller: AbortController; invocationId: string };
      /** The effort this provider last wrote to that native session, so a cleared override can be undone. */
      appliedEffort?: { nativeId: string; effort: string };
    }
  >();
  let observedUsage = false;
  const contextCapability: NonNullable<AgentService['contextCapability']> = () => ({
    provider: config.clientId,
    carrier: 'acp',
    reportsRuntimeWindow: true,
    authoritativeUsage: true,
    usageTelemetry: observedUsage ? 'available' : 'conditional',
    nativeWindowControl: false,
    nativeCompressionControl: false,
    observesCompression: false,
    reason: observedUsage
      ? 'The active ACP client reported authoritative usage.'
      : 'ACP context usage depends on the configured client.',
  });
  const captureInvocationOptions: NonNullable<AgentService['captureInvocationOptions']> = async (input) => {
    assertCurrent();
    const declared = acpConfig();
    const whitelist = [...(input.mcpWhitelist ?? declared.mcpWhitelist ?? [])];
    const mcpSupport = input.mcpSupport ?? config.mcpSupport !== false;
    const frozenAcpMcpServers = await captureAcpMcpSources({
      projectRoot,
      catId: config.id,
      mcpSupport,
      mcpWhitelist: whitelist,
      userProjectRoot: input.workingDirectory,
    });
    assertCurrent();
    const latest = acpConfig().mcpWhitelist ?? [];
    if (
      mcpSupport &&
      input.mcpWhitelist === undefined &&
      (whitelist.length !== latest.length || whitelist.some((id, index) => id !== latest[index]))
    )
      throw new ExecutionAdmissionConflict(
        'ACP session configuration changed during admission; retry this invocation.',
      );
    const issues = mcpSupport ? invocationPluginMcpIssues(whitelist) : [];
    return {
      frozenAcpMcpServers,
      frozenAcpMcpCurrentness: captureInvocationPluginMcpCurrentness(frozenAcpMcpServers),
      ...(issues.length ? { frozenAcpMcpIssues: issues } : {}),
    };
  };

  async function* turn(
    params: { prompt: string; invocationId: string },
    scope: AgentAdapterSessionScope,
    signal: AbortSignal,
  ) {
    const saved = sessions.get(scope.sessionId);
    if (!saved || saved.active) throw new Error('ACP session is unavailable or busy');
    const stop = new AbortController();
    saved.active = { controller: stop, invocationId: params.invocationId };
    const active = AbortSignal.any([lifetime, signal, stop.signal]);
    const options = scope.hostOptions;
    const cwd = options?.workingDirectory ?? projectRoot;
    const callbackEnv = options?.callbackEnv;
    const invocationBound = isInvocationBoundMcpLaunch(callbackEnv);
    const requested = saved.resume?.nativeSessionId ?? saved.nativeId;
    const requireExact = saved.resume?.onUnavailable === 'fail' || options?.requireExactResume === true;
    saved.resume = undefined;
    let lease: Lease | undefined;
    let client: AcpClient | undefined;
    let nativeId: string | undefined;
    let inPrompt = false;
    let cancelRequested = false;
    let permissionLifetime = new AbortController();
    let lastPromptSession: string | undefined;
    let outcome: 'completed' | 'cancelled' | 'failed' = 'failed';
    let errorCode: string | undefined;
    let stopUnconfirmed = false;
    let sessionPrepared = false;
    const abort = () => {
      if (!cancelRequested && inPrompt && nativeId && client && !client.hasPromptFinalResponse(nativeId)) {
        cancelRequested = true;
        client.cancelSession(nativeId);
      }
    };
    active.addEventListener('abort', abort, { once: true });
    try {
      if (options?.toolExecutionPolicy || options?.requiredTools?.length)
        throw new Error('This ACP member has no scoped tool authority');
      // Once admitted, this turn keeps the fixed launch and the same Host capture across waits.
      const mcp = options?.frozenAcpMcpServers ? options : await captureInvocationOptions({ workingDirectory: cwd });
      const frozen = mcp.frozenAcpMcpServers ?? [];
      const current = () => currentAcpMcpServers(mcp) ?? [];
      lease = await leases.acquire(requested, active);
      const turnLease = lease;
      client = turnLease.client;
      const wire = client;
      if (requested && requireExact && !turnLease.resumeAvailable)
        throw new AcpSessionBindingError('原 ACP 会话不可用，历史已保留。');
      const images = await readAcpImageBlocks(
        options?.contentBlocks,
        wire.promptCapabilities,
        active,
        options?.uploadDir,
        options?.resolveTrustedImagePath,
      );
      const provision = async (id?: string) => {
        const creds = invocationBound
          ? null
          : id
            ? resolveSessionCredentialFile('acp', callbackEnv, id)
            : await prepareSessionCredentialFile('acp', callbackEnv);
        const selected = current();
        const tools = await materializeSessionMcpServers(
          selected,
          creds?.env ?? callbackEnv,
          supportsHttpMcpTransport(wire.agentCapabilities?.mcpCapabilities),
        );
        active.throwIfAborted();
        const session = id ? await wire.loadSession(id, cwd, tools) : await wire.newSession(cwd, tools);
        if (id && requireExact && session.sessionId !== id)
          throw new AcpSessionBindingError('ACP restored a different session ID');
        turnLease.remember(session.sessionId);
        if (creds) {
          if (id) await writeSessionCredentialFile(callbackEnv, creds.path);
          bindSessionCredentialFile('acp', session.sessionId, creds.path);
        }
        return { session, tools };
      };

      const preferences = options?.executionPreferences;
      const native = (preferences?.configurationSource ?? config.configurationSource) === 'native_tool';
      const threadEffortOverride = options?.reasoningEffortOverride?.trim() || undefined;
      // A configured agent owns its defaults: only an explicit member value or a thread override is
      // ever written to it, never the Host-side placeholder effort.
      const configuredEffort = threadEffortOverride ?? (config.cli?.effort?.trim() || undefined);
      let effortNotice: string | undefined;
      const desired = {
        model: (preferences ? preferences.model : sessionModel) || undefined,
        effort:
          (options?.reasoningEffortOverride ?? (preferences ? preferences.effort : config.cli?.effort)) || undefined,
      };
      const nativeDefaults =
        native && requested && turnLease.resumeAvailable && !requireExact
          ? await defaultsForNativeResume(wire, cwd, desired, () => wire.newSession(cwd, []))
          : {};
      const metadata: MessageMetadata = { provider: config.provider ?? config.clientId, model };
      // A configured agent decides per model whether it offers a thinking-effort option and which
      // values are legal. Only an explicit effort is ever written, apart from the one correction a
      // resumed session needs while it still carries a tier from before a Host restart. A session is
      // touched only when its tier differs from what is intended here, so a thread override applies
      // from the next reply and clearing it restores the agent's own default.
      const applyConfiguredEffort = async (
        session: AcpNewSessionResult,
        resumed: boolean,
      ): Promise<string | undefined> => {
        const previous = saved.appliedEffort?.nativeId === session.sessionId ? saved.appliedEffort.effort : undefined;
        // A session this instance opened itself starts at the agent default, so an absent record and an
        // absent effort already agree.
        if (configuredEffort === previous && (previous !== undefined || !resumed)) return;
        if (!configuredEffort) {
          // ACP has no "clear". Without a record of this instance writing a tier, only a session it did
          // not open can differ from the agent default: a tier written before a Host restart lives in the
          // agent's own session state and is read back from what the resumed session advertises.
          const current = previous ?? replayableSessionPreferences(session).effort;
          if (!current) return;
          try {
            // The default itself is read once per agent process from an untouched probe session.
            const { effort } = await defaultsForNativeResume(wire, cwd, {}, () => wire.newSession(cwd, []));
            if (effort && effort !== current) await applySessionConfiguration(wire, session, { effort });
          } catch {
            // Keep the record, or its absence, so the next reply looks again.
            return;
          }
          saved.appliedEffort = undefined;
          return;
        }
        try {
          await applySessionConfiguration(wire, session, { effort: configuredEffort });
          saved.appliedEffort = { nativeId: session.sessionId, effort: configuredEffort };
        } catch (error) {
          saved.appliedEffort = undefined;
          if (!threadEffortOverride) return;
          const reason = error instanceof Error ? error.message : String(error);
          // Surfaced through the session `warning` channel: the thread setting must not fail the reply,
          // but it must not silently look applied either (F262).
          return `Thread effort override "${threadEffortOverride}" was not applied: this session's agent offers no matching thinking-effort option, so its own default stays in effect for this reply. (${reason})`;
        }
      };
      const configure = async (session: AcpNewSessionResult, resumed: boolean) => {
        if (native) {
          const defaults = resumed ? nativeDefaults : await captureNativeDefaults(wire, session, cwd, desired.model);
          const configured = await applySessionConfiguration(wire, session, {
            model: desired.model || defaults.model,
            effort: desired.effort || defaults.effort,
          });
          metadata.model = reportedSessionModel(configured) ?? metadata.model;
        } else {
          if (!resumed && sessionModel) {
            try {
              const option = resolveSessionOption(session, 'model', sessionModel);
              if (!option.unchanged && !active.aborted)
                await wire.setSessionConfigOption(session.sessionId, option.configId, option.value);
            } catch {
              // The selected model is optional for legacy managed ACP profiles.
            }
          }
          effortNotice = await applyConfiguredEffort(session, resumed);
        }
      };

      let resuming = Boolean(requested && turnLease.resumeAvailable);
      let setup;
      try {
        setup = await provision(resuming ? requested : undefined);
      } catch (error) {
        if (active.aborted || error instanceof AcpSessionBindingError) throw error;
        if (resuming) {
          if (requireExact) throw new AcpSessionBindingError('原 ACP 会话不可用，历史已保留。', { cause: error });
          resuming = false;
        } else if (current().length === frozen.length) throw error;
        setup = await provision();
      }
      nativeId = setup.session.sessionId;
      saved.nativeId = nativeId;
      if (scope.nativeSessionId && scope.nativeSessionId !== nativeId)
        scope.recordAcpResumeFallback?.(scope.nativeSessionId, nativeId);
      await configure(setup.session, resuming);
      sessionPrepared = true;
      yield { type: 'native_bound', nativeSessionId: nativeId };
      if (effortNotice) {
        yield { type: 'warning', message: effortNotice };
        effortNotice = undefined;
      }

      const promptFor = (freshReplacement: boolean) => {
        const instructions =
          options?.systemPrompt ?? (freshReplacement ? options?.resumeFallbackSystemPrompt : undefined);
        return instructions ? instructions + '\n\n' + params.prompt : params.prompt;
      };
      const reportUnavailable = current();
      const missing = frozen.filter((server) => !reportUnavailable.includes(server)).map(({ name }) => name);
      missing.push(...(mcp.frozenAcpMcpIssues ?? []).map(({ capabilityId }) => capabilityId));
      const toolNotice = missing.length
        ? '可选插件能力暂不可用：' + [...new Set(missing)].join(', ') + '。任务需要这些能力时请明确说明不可用。'
        : undefined;
      if (toolNotice)
        yield {
          [hostAcpUpdate]: { type: 'system_info', catId: config.id, content: toolNotice, timestamp: Date.now() },
        };

      const streamPrompt = async function* (id: string, prompt: string, tools: AcpMcpServer[], replacement: boolean) {
        let updates = 0;
        let visible = false;
        let warnedAboutCapacity = false;
        const state = createAcpSessionState();
        const began = Date.now();
        for (let attempt = 0; ; attempt++) {
          active.throwIfAborted();
          const boundaryReason = attempt ? 'provider_busy' : replacement ? 'missing_session' : undefined;
          const receipt: PreparedProviderRequestV1 = {
            v: 1,
            ...(boundaryReason ? { boundaryReason } : {}),
            message: { body: prompt },
            nativeInstructions: [],
            runtime: {
              provider: config.provider ?? config.clientId,
              carrier: 'acp',
              model: metadata.model,
              protocol: 'acp',
            },
            tools: {
              finalSurface: 'unknown',
              ...(tools.length ? { declaredServerNames: tools.map(({ name }) => name).sort() } : {}),
            },
            providerNativeVisibility: 'unknown',
          };
          await options?.beforeProviderLaunch?.(receipt);
          active.throwIfAborted();
          inPrompt = true;
          cancelRequested = false;
          lastPromptSession = id;
          const stream = wire.promptStream(id, withAcpImages(prompt, images), { idleStallMs: 0, timeoutMs: 0 });
          try {
            while (true) {
              const next = await stream.next();
              if (next.done) {
                const thinking = flushAcpThinking(state, config.id, metadata);
                if (thinking) yield { [hostAcpUpdate]: thinking };
                if (next.value === 'cancelled' && wire.hasPromptFinalResponse(id))
                  for (const result of settlePendingAcpRecalls(state, config.id, metadata, 'cancelled'))
                    yield { [hostAcpUpdate]: result };
                return { updates, visible, stopReason: next.value, elapsed: Date.now() - began };
              }
              const update = next.value.update;
              if (update?.sessionUpdate === 'provider_capacity_signal') {
                if (!warnedAboutCapacity && typeof update.message === 'string') {
                  warnedAboutCapacity = true;
                  yield {
                    [hostAcpUpdate]: {
                      type: 'provider_signal',
                      catId: config.id,
                      content: JSON.stringify({
                        type: 'warning',
                        presentation: 'transient_status',
                        message: metadata.provider + ' 服务端容量不足，正在重试 (' + update.message.slice(0, 100) + ')',
                      }),
                      metadata,
                      timestamp: Date.now(),
                    },
                  };
                }
                continue;
              }
              if (
                update?.sessionUpdate === 'stream_idle_warning' ||
                update?.sessionUpdate === 'stream_tool_wait_warning'
              )
                continue;
              updates++;
              const result = transformAcpEvent(next.value, config.id, metadata, state);
              for (const message of Array.isArray(result) ? result : result ? [result] : []) {
                const used = message.metadata?.usage?.contextUsedTokens;
                if (message.type === 'agent_loop' && used !== undefined && used >= 0) observedUsage = true;
                visible ||= ['text', 'tool_use', 'tool_result'].includes(message.type);
                yield { [hostAcpUpdate]: message };
              }
            }
          } catch (error) {
            const terminal =
              error instanceof AcpStreamIdleError || error instanceof AcpTimeoutError
                ? 'timeout'
                : error instanceof AcpSessionCancelledError && wire.hasPromptFinalResponse(id)
                  ? 'cancelled'
                  : undefined;
            if (terminal)
              for (const result of settlePendingAcpRecalls(state, config.id, metadata, terminal))
                yield { [hostAcpUpdate]: result };
            const backoff = retryDelays[attempt];
            if (
              updates ||
              backoff === undefined ||
              !(error instanceof AcpProtocolError) ||
              !(
                /turn\.agent_busy|another turn.*is active/i.test(error.message) ||
                (typeof error.data === 'object' &&
                  error.data !== null &&
                  'code' in error.data &&
                  error.data.code === 'turn.agent_busy')
              )
            )
              throw error;
            inPrompt = false;
            lastPromptSession = undefined;
            await delay(backoff, undefined, { signal: active });
          } finally {
            // Cancel abandoned prompts before the wire drops its active request.
            abort();
            inPrompt = false;
            await stream.return('cancelled');
          }
        }
      };

      const guard = options?.auditContext;
      const approval = (id: string) =>
        config.executionApproval === 'ask_user'
          ? createAcpPermissionHandler({
              mode: 'ask_user',
              sessionId: id,
              defaultDecision: acpConfig().permissionPolicy === 'deny' ? 'reject' : 'allow',
              ...(guard ? { owner: guard } : {}),
              port: options?.runtimeInteractionPort,
              signal: AbortSignal.any([active, permissionLifetime.signal]),
              isActive: () => inPrompt,
            })
          : undefined;
      wire.setSessionPermissionHandler(nativeId, approval(nativeId));
      const decorate = (prompt: string) => (toolNotice ? prompt + '\n\n[Host 工具状态]\n' + toolNotice : prompt);
      let result = yield* streamPrompt(
        nativeId,
        decorate(promptFor(Boolean(requested && !resuming))),
        setup.tools,
        false,
      );
      if (
        !requireExact &&
        resuming &&
        !active.aborted &&
        !result.updates &&
        result.stopReason === 'end_turn' &&
        wire.hasPromptFinalResponse(nativeId) &&
        result.elapsed < 3_000
      ) {
        const replaced = nativeId;
        permissionLifetime.abort('provider_cancelled');
        permissionLifetime = new AbortController();
        wire.setSessionPermissionHandler(replaced, (_request, respond) => respond({ cancelled: true }));
        setup = await provision();
        nativeId = setup.session.sessionId;
        saved.nativeId = nativeId;
        await configure(setup.session, false);
        scope.recordAcpResumeFallback?.(replaced, nativeId);
        yield { type: 'native_bound', nativeSessionId: nativeId };
        if (effortNotice) {
          yield { type: 'warning', message: effortNotice };
          effortNotice = undefined;
        }
        wire.setSessionPermissionHandler(nativeId, approval(nativeId));
        result = yield* streamPrompt(nativeId, decorate(promptFor(true)), setup.tools, true);
      }
      if (active.aborted) outcome = 'cancelled';
      else {
        const acknowledged = wire.hasPromptFinalResponse(nativeId);
        if (acknowledged && result.stopReason === 'end_turn' && result.visible) outcome = 'completed';
        else {
          const empty = acknowledged && result.stopReason === 'end_turn';
          errorCode = empty ? 'empty_response' : 'prompt_failure';
          const message = empty
            ? `${metadata.provider} 未返回可用回复或工具调用，无法确认本轮成功。上游未提供失败原因；请检查该成员的额度、登录状态及执行记录后重试。`
            : acknowledged
              ? `ACP prompt stopped: ${result.stopReason}`
              : 'ACP did not return a completed response';
          yield { type: 'error', code: errorCode, message, disposition: 'terminal' };
        }
      }
    } catch (error) {
      if (active.aborted) outcome = 'cancelled';
      else {
        errorCode =
          error instanceof AcpImageInputError
            ? error.code
            : error instanceof AcpSessionBindingError
              ? 'resume_unavailable'
              : sessionPrepared
                ? 'prompt_failure'
                : 'init_failure';
        const protocolError = error instanceof AcpSessionBindingError ? error.cause : error;
        const data = protocolError instanceof AcpProtocolError ? protocolError.data : undefined;
        const envelope = data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;
        const detail = protocolError === error && typeof envelope?.error === 'string' ? envelope.error : '';
        const rawText = envelope?.diagnostics;
        const cliDiagnostics =
          typeof rawText === 'string' && rawText.trim()
            ? buildCliDiagnosticContext({
                rawText,
                debugRef: { command: config.provider ?? config.clientId, signal: null },
              })
            : undefined;
        const message = error instanceof Error ? error.message : 'ACP turn failed';
        const display = detail ? message + ' — ' + detail : message;
        if (cliDiagnostics) {
          yield {
            [hostAcpUpdate]: {
              type: 'error',
              catId: config.id,
              errorCode,
              error: display,
              metadata: { provider: config.provider ?? config.clientId, model, cliDiagnostics },
              timestamp: Date.now(),
            },
          };
        } else yield { type: 'error', code: errorCode, message: display, disposition: 'terminal' };
      }
    } finally {
      permissionLifetime.abort('provider_cancelled');
      active.removeEventListener('abort', abort);
      if (nativeId && client) {
        if (lastPromptSession === nativeId && !client.hasPromptFinalResponse(nativeId) && !client.hasExited) {
          stopUnconfirmed = true;
          if (!cancelRequested) client.cancelSession(nativeId);
        }
        client.setSessionPermissionHandler(nativeId, (_request, respond) => respond({ cancelled: true }));
        if (invocationBound) await lease?.closeTurn().catch(() => {});
      }
      try {
        if (await lease?.release()) stopUnconfirmed = false;
      } catch (error) {
        if (!lease || !client || !(error instanceof AcpChildExitTimeout) || !client.ownsShutdownTimeout(error))
          throw error;
        let confirmed = false;
        if (outcome === 'completed' && !stopUnconfirmed) {
          await error.waitForExit(active);
          confirmed = !active.aborted && client.hasExited;
        }
        if (!confirmed) {
          stopUnconfirmed = true;
          const { id: leaseId } = lease;
          if (error.nativeExit)
            options?.onAcpCarrierLateExit?.(
              error.nativeExit.then((event) => ({ v: 1, kind: 'acp_child_exit', leaseId, ...event })),
            );
          throw error;
        }
      } finally {
        if (stopUnconfirmed) scope.recordAcpStopUnconfirmed?.();
        saved.active = undefined;
      }
    }
    yield { type: 'done', outcome, ...(errorCode ? { errorCode } : {}) };
  }

  const provider = createAgentAdapterSessionProvider(
    async (action, params, signal, scope) => {
      if (action === 'describe') return { title: config.displayName ?? config.id };
      if (typeof params.sessionId !== 'string') throw new Error('ACP session scope is unavailable');
      const { sessionId } = params;
      if (action === 'openSession' && scope) {
        sessions.set(sessionId, {
          ...(scope.resumeNativeSessionId && scope.resumePolicy
            ? { resume: { nativeSessionId: scope.resumeNativeSessionId, onUnavailable: scope.resumePolicy } }
            : {}),
        });
        return { ok: true, binding: { state: 'pending_first_input' } };
      }
      if (action === 'startTurn' && scope && signal) {
        if (typeof params.prompt !== 'string' || typeof params.invocationId !== 'string')
          throw new Error('ACP turn is invalid');
        return turn({ prompt: params.prompt, invocationId: params.invocationId }, scope, signal);
      }
      if (action === 'cancel') {
        const turn = sessions.get(sessionId)?.active;
        if (!turn || turn.invocationId !== params.invocationId) return { ok: false, code: 'turn_ended' };
        turn.controller.abort();
        return { ok: true };
      }
      if (action === 'release') {
        const session = sessions.get(sessionId);
        sessions.delete(sessionId);
        session?.active?.controller.abort();
        try {
          if (session?.nativeId) await leases.releaseSession(session.nativeId);
          return { ok: true };
        } catch (error) {
          return {
            ok: false,
            code: 'failed',
            reason: error instanceof Error ? error.message : 'ACP session release failed',
          };
        }
      }
      return { status: 'unsupported' };
    },
    lifetime,
    { hostAcpCompatibility: true },
  );
  return { ...provider, usesSessionInstructions: false, captureInvocationOptions, contextCapability };
}
