import { randomUUID } from 'node:crypto';
import { deploymentDefaults } from '@cat-cafe/shared';
import { buildCliDiagnosticContext } from '../../../../../../utils/cli-diagnostics.js';
import { isInvocationBoundMcpLaunch } from '../session-credential-file.js';
import { extractMissingCredential } from './dsh/credential-error.js';
import { createAcpPermissionHandler } from './permissions/acp-permission-interaction.js';
/**
 * AcpAgentService — Generic AgentService implementation backed by ACP protocol.
 *
 * F161: Renamed from GeminiAcpAdapter. Provider-agnostic — works with any CLI
 * that speaks ACP (gemini --acp, opencode acp, etc.).
 *
 * Phase C (F149): Acquires a client lease from AcpProcessPool per invocation.
 * Pool handles lifecycle (spawn, init, idle TTL, eviction, zombie cleanup).
 *
 * Key behaviors:
 *   - Pool-backed: each invoke() acquires lease, releases in finally
 *   - Session reuse: if options.sessionId is provided (from session chain), reuse
 *     the existing ACP session for multi-turn memory. Falls back to newSession()
 *     if the session is gone (process restarted, evicted, etc.).
 *   - 4-window abort coverage (pre-invoke, post-newSession, post-yield, during-prompt)
 *   - Failure classification: init_failure / prompt_failure / model_capacity / mcp_pollution / stream_idle_stall / turn_budget_exceeded
 *   - System prompt: prepended to prompt text (ACP agents have no system prompt flag)
 */

import { type CatId, type ClientId, catRegistry } from '@cat-cafe/shared';
import {
  captureInvocationPluginMcpCurrentness,
  invocationPluginMcpIssues,
} from '../../../../../../config/capabilities/invocation-plugin-mcp-view.js';
import { getCatEffort } from '../../../../../../config/cat-config-loader.js';
import { getCatModel } from '../../../../../../config/cat-models.js';
import { readDshNativeAccount } from '../../../../../../config/native-accounts/dsh-account.js';
import type { DshNativeLaunch } from '../../../../../../config/native-accounts/dsh-installation.js';
import {
  type DshDefaultsLaunch,
  readDshNativeDefaultModel,
} from '../../../../../../config/native-accounts/dsh-native-default-model.js';
import { readKimiNativeAccount } from '../../../../../../config/native-accounts/kimi-account.js';
import type { KimiNativeLaunch } from '../../../../../../config/native-accounts/kimi-installation.js';
import { createModuleLogger } from '../../../../../../infrastructure/logger.js';
import { createPromptDigest } from '../../../context/prompt-digest.js';
import type {
  AgentMessage,
  AgentService,
  AgentServiceOptions,
  MessageMetadata,
  PreparedProviderRequestV1,
} from '../../../types.js';
import { agentServiceGeneration } from '../../registry/AgentRegistry.js';
import { isExpectedUserCancelSignal } from '../../user-cancel-signal.js';
import {
  type AcpCapacitySignal,
  AcpClient,
  type AcpPermissionHandler,
  AcpProtocolError,
  AcpSessionCancelledError,
  AcpStreamIdleError,
  AcpTimeoutError,
} from './AcpClient.js';
import { type AcpLease, type AcpProcessPool, DEFAULT_ACP_IDLE_TTL_MS, type PoolKey } from './AcpProcessPool.js';
import {
  bindSessionCredentialFile,
  type PreparedCredentialEnv,
  prepareSessionCredentialFile,
  resolveSessionCredentialFile,
  writeSessionCredentialFile,
} from './acp-credential-file.js';
import { createAcpSessionState, flushAcpThinking, transformAcpEvent } from './acp-event-transformer.js';
import { readAcpImageBlocks, withAcpImages } from './acp-image-input.js';
import { AcpImageInputError, type AcpPromptInput } from './acp-prompt-content.js';
import {
  callbackEnvDiagnostic,
  materializeIcodeSessionMcpServers,
  materializeSessionMcpServers,
  supportsHttpMcpTransport,
} from './acp-session-env.js';
import { settlePendingAcpRecalls } from './acp-tool-events.js';
import { AcpSessionBindingError } from './active-session-cache.js';
import { createAgyAcpPermissionHandler } from './agy/agy-acp-permission.js';
import { type AgyAcpConfig, prepareAgyAcpSession, selectAgyAcpModel } from './agy/agy-acp-session.js';
import { prepareAgyAcpResume } from './agy/agy-acp-session-recovery.js';
import { captureAcpMcpSources } from './configuration/acp-mcp-source.js';
import { invokeDshMember } from './dsh/dsh-member-invocation.js';
import { DshTurnInput } from './dsh/dsh-turn-input.js';
import { type AcpRequestInputBridge, createAcpRequestInputBridge } from './icode/runtime-interaction-adapter.js';
import { invokeKimiMember } from './kimi/kimi-member-invocation.js';
import {
  captureKimiLedgerBoundary,
  formatKimiTurnFailure,
  type KimiLedgerBoundary,
  type KimiTurnFailure,
  type KimiTurnOutcome,
  readKimiTurnOutcome,
  resolveKimiShareDir,
} from './kimi/kimi-turn-outcome.js';
import { AcpChildExitTimeout } from './lifecycle/acp-child-shutdown.js';
import {
  captureNativeDefaults,
  configureDshNativeSession,
  defaultsForNativeResume,
} from './native-session-defaults.js';
import { applySessionConfiguration, reportedSessionModel } from './session-configuration.js';
import type {
  AcpInitializeResult,
  AcpMcpServer,
  AcpNewSessionResult,
  AcpPromptCapabilities,
  AcpSessionUpdate,
} from './types.js';

const log = createModuleLogger('acp-agent');

// The Windows DSH idle-eviction incident needed 109.436s to confirm the child's exit.
const ACP_RETIREMENT_ADMISSION_WAIT_MS = 120_000;

/**
 * turn.agent_busy: the ACP agent (e.g. kimi) rejected session/prompt because an
 * internally-launched turn (background-task completion steer, goal continuation)
 * still occupies the session's single-turn slot. The harness cannot see these
 * internal turns, so the rejection arrives as -32600 with zero prior events.
 * Such turns are usually short — retry with bounded backoff instead of failing
 * the invocation outright. Retry is only safe because the rejected prompt never
 * started a turn (zero events yielded).
 */
const DEFAULT_AGENT_BUSY_RETRY_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000];

/** Structural surface needed by the busy-retry wrapper (AcpClient-compatible). */
interface PromptStreamClient {
  promptStream(
    sessionId: string,
    input: AcpPromptInput,
    options?: { timeoutMs?: number; idleWarningMs?: number; idleStallMs?: number },
  ): AsyncGenerator<AcpSessionUpdate, unknown>;
}

function isAgentBusyError(err: unknown): boolean {
  if (!(err instanceof AcpProtocolError)) return false;
  const data = err.data;
  if (typeof data === 'object' && data !== null && (data as Record<string, unknown>).code === 'turn.agent_busy') {
    return true;
  }
  return /turn\.agent_busy|another turn.*is active/i.test(err.message);
}

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type ResumeDisposition = 'fresh_without_resume' | 'resume_requested' | 'resumed' | 'load_failed_fresh' | 'sealed_fresh';

type PromptPhase =
  | 'not_started'
  | 'active_unacknowledged'
  | 'provider_acknowledged'
  | 'locally_terminated_unacknowledged'
  /**
   * Busy-retry backoff: NO harness session/prompt is in flight — the agent is
   * running one of its own internal turns. Abort in this window must NOT send
   * session/cancel or seal the session: that would kill the agent-internal
   * turn this retry is deliberately waiting out.
   */
  | 'busy_backoff';

export interface AcpAgentServiceConfig {
  /** Factory admitted the reviewed Desktop turn bridge for this pooled carrier. */
  dshTurnInput?: boolean;
  executionApproval?: 'auto' | 'ask_user';
  defaultPermissionDecision?: 'allow' | 'reject';
  /** Factory-verified installed native DSH, separate from ordinary pooled sessions. */
  nativeDsh?: DshNativeLaunch;
  /** Opaque model value from the admitted Desktop ACP profile. */
  dshDefaultModel?: string;
  /** Registered launch before the Host adds its per-turn overrides. */
  dshDefaultsLaunch?: DshDefaultsLaunch;
  nativeKimi?: KimiNativeLaunch;
  antigravity?: AgyAcpConfig;
  catId: CatId;
  pool: AcpProcessPool;
  poolKey: PoolKey;
  /** Project root (monorepo root) — used as default session cwd */
  projectRoot: string;
  /**
   * MCP whitelist from ACP variant config. When set, MCP servers are resolved
   * at invocation admission from capabilities.json, before the lease wait.
   * Capability toggles affect the next invocation without a registry rebuild.
   */
  mcpWhitelist?: string[];
  /** @deprecated Pre-resolved MCP servers. Prefer mcpWhitelist for per-invocation capture. */
  mcpServers?: AcpMcpServer[];
  /** Factory-owned construction identity; display labels do not establish the execution client. */
  clientId?: ClientId;
  /** Provider name for metadata (e.g. 'google', 'opencode'). Defaults to 'acp'. */
  providerName?: string;
  /** Model name for metadata. Defaults to 'acp'. */
  modelName?: string;
  /** ACP session model override sent via session/set_config_option when the agent exposes model selection. */
  sessionModel?: string;
  /**
   * Protocol adapter selection. 'icode' switches the service onto iCode's ACP
   * dialect: model selection via standard session/set_model (fail-loud), no
   * stdio MCP injection and no overlay re-injection on session/load, and
   * per-turn session/close of the live instance.
   */
  protocolAdapter?: 'icode';
  /** #1208: model/window already applied to this process-pool generation. */
  contextBinding?: import('../../../types.js').AgentContextBinding;
  /** When false, disables ALL MCP servers (base + per-project) for this member. */
  mcpSupport?: boolean;
  /**
   * #1186: Configured ACP Idle TTL from member's pool config (ms).
   * Used as the authoritative idle stall threshold for all "no events" termination
   * paths in promptStream (both tool and non-tool idle). Previously, hardcoded
   * constants (90s stall, 180s tool ceiling) overrode the user's configured value.
   */
  idleTtlMs?: number;
  /**
   * turn.agent_busy retry backoff delays (ms). Each entry is one retry wait after
   * a zero-event busy rejection; exhaustion surfaces the error as `agent_busy`.
   * Defaults to DEFAULT_AGENT_BUSY_RETRY_DELAYS_MS (~2min total window, covering
   * typical agent-internal turns like background-task completion steers).
   */
  agentBusyRetryDelaysMs?: number[];
}

/** @deprecated Use AcpAgentServiceConfig. Kept for backward compat during transition. */
export type GeminiAcpAdapterConfig = AcpAgentServiceConfig;

/**
 * Launch-boundary tool evidence for ACP carriers.
 *
 * The ACP session config declares MCP servers but the host never sees their
 * tool schemas; the agent fetches `tools/list` itself. Declared server names are
 * real evidence and must reach telemetry (otherwise DSH's pre-change baseline
 * reads as a fake zero-tool surface), while counts stay explicitly unmeasured.
 */
function declaredUnknownToolSurface(servers: readonly { readonly name: string }[]) {
  return Object.freeze({
    finalSurface: 'unknown' as const,
    ...(servers.length > 0
      ? { declaredServerNames: Object.freeze(servers.map((server) => server.name).sort()) as readonly string[] }
      : {}),
  });
}

export class AcpAgentService implements AgentService {
  readonly cancellationMode = 'drain' as const;
  /**
   * #1838: an ACP provider process belongs to the multiplex pool, not to one turn. It can serve
   * several leases and outlive a turn, so no per-execution Windows host link owns it. Declaring no
   * Job coverage keeps recovery honest: an unproven stop stays unknown instead of claiming a
   * teardown for a shared process. A clean final prompt response remains this turn's own proof.
   */
  readonly windowsProviderHosts = false;
  private readonly nativeDsh?: DshNativeLaunch;
  private readonly dshDefaultModel?: string;
  private readonly dshDefaultsLaunch?: DshDefaultsLaunch;
  private readonly dshTurnInput: boolean;
  private readonly nativeKimi?: KimiNativeLaunch;
  private readonly antigravity?: AgyAcpConfig;
  readonly catId: CatId;
  private readonly pool: AcpProcessPool;
  private readonly poolKey: PoolKey;
  private readonly projectRoot: string;
  /** Admission whitelist — when non-null, MCP servers are captured fresh for each invocation. */
  private readonly mcpWhitelist: string[] | null;
  /** Pre-resolved servers (legacy/test path). Used only when mcpWhitelist is null. */
  private readonly mcpServers: AcpMcpServer[];
  private readonly providerName: string;
  private readonly clientId?: ClientId;
  /**
   * ACP native tools may omit a configured model from the member record.  The
   * first session then reports its actual model through configOptions; keep
   * that value mutable so messages and request-generation evidence carry the
   * real identity instead of the transport placeholder "acp".
   */
  private modelName: string;
  private readonly sessionModel?: string;
  readonly protocolAdapter: 'icode' | undefined;
  private readonly executionApproval: 'auto' | 'ask_user';
  private readonly defaultPermissionDecision?: 'allow' | 'reject';
  private readonly appliedContextBinding?: import('../../../types.js').AgentContextBinding;
  private readonly mcpSupportEnabled: boolean;
  /**
   * #1186: Resolved ACP idle TTL — authoritative threshold for all no-event termination.
   * Always concrete: defaults to DEFAULT_ACP_IDLE_TTL_MS (30m) when config omits it,
   * so promptStream never falls back to the client's hardcoded 90s/15m defaults.
   */
  private readonly idleTtlMs: number;
  /** turn.agent_busy retry backoff schedule — see AcpAgentServiceConfig.agentBusyRetryDelaysMs. */
  private readonly agentBusyRetryDelaysMs: number[];
  /** Becomes true only after this concrete ACP service observes usable standard usage telemetry. */
  private observedUsageUpdate = false;

  async releaseSession(nativeSessionId: string): Promise<void> {
    await this.pool.releaseSession(this.poolKey, nativeSessionId);
  }

  constructor(config: AcpAgentServiceConfig) {
    this.dshTurnInput = config.dshTurnInput === true;
    this.nativeDsh = config.nativeDsh;
    this.dshDefaultModel = config.dshDefaultModel;
    this.dshDefaultsLaunch = config.dshDefaultsLaunch ?? config.nativeDsh;
    this.nativeKimi = config.nativeKimi;
    this.antigravity = config.antigravity;
    this.catId = config.catId;
    this.clientId = config.clientId;
    this.pool = config.pool;
    this.poolKey = config.poolKey;
    this.projectRoot = config.projectRoot;
    this.mcpWhitelist = config.mcpWhitelist ?? null;
    this.mcpServers = config.mcpServers ?? [];
    this.providerName = config.providerName ?? 'acp';
    this.modelName = config.modelName ?? config.sessionModel ?? 'acp';
    this.sessionModel = config.sessionModel?.trim() || undefined;
    this.protocolAdapter = config.protocolAdapter;
    this.executionApproval = config.executionApproval ?? 'auto';
    this.defaultPermissionDecision = config.defaultPermissionDecision;
    this.appliedContextBinding = config.contextBinding;
    this.mcpSupportEnabled = config.mcpSupport !== false;
    this.idleTtlMs = config.idleTtlMs ?? DEFAULT_ACP_IDLE_TTL_MS;
    this.agentBusyRetryDelaysMs = config.agentBusyRetryDelaysMs ?? DEFAULT_AGENT_BUSY_RETRY_DELAYS_MS;
  }

  implementationSnapshot() {
    return Object.freeze({
      key: 'builtin:acp',
      generation: agentServiceGeneration(this),
      ...(this.clientId ? { clientId: this.clientId } : {}),
    });
  }

  /** Resolve the same existing MCP sources before admission can wait for a process. */
  async captureInvocationOptions(input: Parameters<NonNullable<AgentService['captureInvocationOptions']>>[0]) {
    const mcpSupport = input.mcpSupport ?? this.mcpSupportEnabled;
    const frozenAcpMcpServers = await captureAcpMcpSources({
      projectRoot: this.projectRoot,
      catId: this.catId as string,
      mcpSupport,
      mcpWhitelist: input.mcpWhitelist ?? this.mcpWhitelist,
      userProjectRoot: input.workingDirectory,
      legacyServers: this.mcpServers,
    });
    const toolIssues = mcpSupport ? invocationPluginMcpIssues(input.mcpWhitelist ?? this.mcpWhitelist) : [];
    return {
      frozenAcpMcpServers,
      frozenAcpMcpCurrentness: captureInvocationPluginMcpCurrentness(frozenAcpMcpServers),
      ...(toolIssues.length ? { frozenAcpMcpIssues: toolIssues } : {}),
    };
  }

  /**
   * iCode adapter: select the session model via the standard `session/set_model`
   * (modelId = iCode model profile id). Returns an error message on failure —
   * callers must surface it instead of silently continuing on the agent's
   * default model. No-op when no session model is configured.
   */
  private async applyIcodeSessionModel(
    client: { setSessionModel(sessionId: string, modelId: string): Promise<void> },
    sessionId: string,
  ): Promise<string | null> {
    const modelId = this.sessionModel;
    if (!modelId) return null;
    try {
      await client.setSessionModel(sessionId, modelId);
      log.info({ sessionId, model: modelId }, 'ACP session model selected (icode session/set_model)');
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  injectsL0Natively(): boolean {
    return Boolean(this.antigravity);
  }

  supportsToolExecutionPolicy(policy: import('../../../types.js').ToolExecutionPolicy): boolean {
    if (this.nativeDsh || this.nativeKimi) return policy.mode === 'plugin_native' && Boolean(policy.memberSession);
    return Boolean(this.antigravity) && policy.mode === 'read_only';
  }

  assertScopedMemberAccount(account: import('@cat-cafe/shared').ExecutionAccountSnapshot): void {
    if (this.nativeKimi && account.authType !== 'oauth') throw new Error('kimi_scoped_native_account_unavailable');
  }

  async resolveScopedNativeAccount(input: { readonly workingDirectory: string; readonly accountRef?: string }) {
    if (this.nativeKimi)
      return (await readKimiNativeAccount(this.nativeKimi, this.sessionModel ?? this.modelName, input.accountRef))
        .profile;
    if (!this.nativeDsh) return null;
    return (await readDshNativeAccount(this.nativeDsh, this.sessionModel ?? this.modelName, input.workingDirectory))
      .profile;
  }

  freshnessCarrierCapability(): import('../../../types.js').AgentFreshnessCarrierCapability {
    // Factory admission verifies the bridge; each invocation still requires a successful wire handshake.
    return {
      provider: this.antigravity ? 'google' : 'other',
      carrier: this.antigravity ? 'agy_acp' : 'other',
      deliverySemantics: this.dshTurnInput ? 'exact_active_turn' : 'unsupported',
      activeInvocationGuidance: this.dshTurnInput ? 'supported' : 'unsupported',
    };
  }

  contextCapability(): import('../../../types.js').AgentContextCapability {
    const nativeWindowControl = this.providerName === 'kimi' || this.providerName === 'opencode';
    return {
      provider: this.providerName,
      carrier: 'acp',
      reportsRuntimeWindow: true,
      authoritativeUsage: true,
      usageTelemetry: this.observedUsageUpdate ? 'available' : 'conditional',
      nativeWindowControl,
      nativeCompressionControl: false,
      observesCompression: false,
      reason: this.observedUsageUpdate
        ? `Active ACP agent emitted authoritative usage_update telemetry${
            nativeWindowControl ? ' and applies the member window at process spawn' : ''
          }`
        : `ACP lifecycle support is conditional until the active agent emits usage_update.used${
            nativeWindowControl ? '; the member window is applied at process spawn' : ''
          }`,
    };
  }

  contextBinding(): import('../../../types.js').AgentContextBinding | undefined {
    return this.appliedContextBinding;
  }

  private observeUsageTelemetry(event: AcpSessionUpdate): void {
    if (event.update?.sessionUpdate !== 'usage_update') return;
    const used = event.update.used;
    if (typeof used === 'number' && Number.isFinite(used) && used >= 0) {
      this.observedUsageUpdate = true;
    }
  }

  /**
   * promptStream wrapper that absorbs turn.agent_busy rejections. The agent rejects
   * a new prompt while one of ITS OWN internal turns (background-task completion
   * steer, goal continuation — invisible to the harness) occupies the session.
   * The rejection arrives before the prompt starts a turn (zero events), so
   * retrying after a backoff is safe and cannot double-send user-visible output.
   * Any other error — or a failure after real events flowed — propagates unchanged.
   */
  private async *promptStreamWithBusyRetry(
    client: PromptStreamClient,
    sessionId: string,
    prompt: AcpPromptInput,
    opts: { timeoutMs?: number; idleWarningMs?: number; idleStallMs?: number },
    ctx: Record<string, unknown>,
    signal?: AbortSignal,
    hooks?: {
      beforeAttempt?: (attempt: number) => Promise<void>;
      onAttemptStart?: () => void;
      onBackoff?: (attempt: number, delayMs: number) => void;
      onAbandoned?: () => void;
    },
  ): AsyncGenerator<AcpSessionUpdate> {
    const delays = this.agentBusyRetryDelaysMs;
    for (let attempt = 0; ; attempt++) {
      let yieldedEvents = 0;
      await hooks?.beforeAttempt?.(attempt);
      hooks?.onAttemptStart?.();
      try {
        const stream = client.promptStream(sessionId, prompt, opts);
        let yielding = false;
        try {
          while (true) {
            const next = await stream.next();
            if (next.done) {
              if (next.value === 'cancelled' && !signal?.aborted) throw new AcpPromptCancelledError();
              if (this.antigravity && next.value !== 'end_turn')
                throw new Error(`AGY ACP prompt stopped: ${String(next.value)}`);
              if (!signal?.aborted && typeof next.value === 'string' && next.value !== 'end_turn')
                throw new Error(`ACP prompt stopped: ${next.value}`);
              break;
            }
            yieldedEvents++;
            yielding = true;
            yield next.value;
            yielding = false;
          }
        } finally {
          if (yielding) hooks?.onAbandoned?.();
          await stream.return(undefined);
        }
        return;
      } catch (err) {
        if (!isAgentBusyError(err) || yieldedEvents > 0 || attempt >= delays.length) throw err;
        const delayMs = delays[attempt];
        if (delayMs === undefined) throw err; // unreachable: attempt < delays.length
        log.warn(
          { ...ctx, sessionId, busyAttempt: attempt + 1, maxRetries: delays.length, delayMs },
          'ACP agent busy with an internal turn — backing off before prompt retry',
        );
        hooks?.onBackoff?.(attempt + 1, delayMs);
        await sleepWithAbort(delayMs, signal);
      }
    }
  }

  /**
   * Kimi's ACP bridge settles non-auth provider failures as a clean `end_turn`,
   * so the only surviving cause is the CLI's own turn ledger. Native home comes
   * from the child's exact env (never ambient); the workspace comes from the
   * session's effective cwd, which differs from the process bootstrap cwd.
   */
  private kimiShareDir(client: object): string | null {
    if (!this.nativeKimi) return null;
    const spawnContext = 'spawnContext' in client ? (client as SpawnContextCarrier).spawnContext : undefined;
    return spawnContext ? resolveKimiShareDir(spawnContext.env) : null;
  }

  /** Snapshot the ledger append position before the prompt; only new records count. */
  private async captureKimiBoundary(
    client: object,
    sessionId: string | undefined,
    sessionCwd: string,
  ): Promise<KimiLedgerBoundary | null> {
    const shareDir = this.kimiShareDir(client);
    if (!shareDir || !sessionId) return null;
    try {
      return await captureKimiLedgerBoundary({ shareDir, cwd: sessionCwd, sessionId });
    } catch {
      // Diagnostics must never decide the turn; absence of evidence stays honest.
      return null;
    }
  }

  private async kimiTurnOutcomeFor(
    client: object,
    sessionId: string | undefined,
    sessionCwd: string,
    boundary: KimiLedgerBoundary | null,
  ): Promise<KimiTurnOutcome | null> {
    const shareDir = this.kimiShareDir(client);
    if (!shareDir || !sessionId || !boundary) return null;
    try {
      return await readKimiTurnOutcome({ shareDir, cwd: sessionCwd, sessionId, boundary });
    } catch {
      return null;
    }
  }

  async *invoke(prompt: string, options?: AgentServiceOptions): AsyncIterable<AgentMessage> {
    if (this.nativeKimi && (options?.pluginNativeLaunch || options?.toolExecutionPolicy?.mode === 'plugin_native')) {
      yield* invokeKimiMember({
        catId: this.catId,
        modelSelection: this.sessionModel ?? this.modelName,
        native: this.nativeKimi,
        prompt,
        options,
      });
      return;
    }
    if (this.nativeDsh && (options?.pluginNativeLaunch || options?.toolExecutionPolicy?.mode === 'plugin_native')) {
      yield* invokeDshMember({
        catId: this.catId,
        modelSelection: this.sessionModel ?? this.modelName,
        native: this.nativeDsh,
        prompt,
        options,
      });
      return;
    }
    if (!this.antigravity) {
      yield* this.invokeTurn(prompt, options);
      return;
    }
    let terminal: AgentMessage | undefined;
    for await (const message of this.invokeTurn(prompt, options)) {
      if (message.type === 'done') terminal = message;
      else yield message;
    }
    if (terminal) yield terminal;
  }

  private async *invokeTurn(prompt: string, options?: AgentServiceOptions): AsyncIterable<AgentMessage> {
    const metadata: MessageMetadata = { provider: this.providerName, model: this.modelName };
    const adoptObservedNativeModel = (model: string | undefined) => {
      const value = model?.trim();
      if (!value || this.sessionModel) return;
      this.modelName = value;
      metadata.model = value;
    };
    // Diagnostic context: threadId + invocationId for correlating thread-specific failures
    const threadId = options?.auditContext?.threadId;
    const invocationId = options?.auditContext?.invocationId;
    const ctx = { catId: this.catId, threadId, invocationId };
    // F197 KD-5: per-invocation transformer state for toolCallId dedup + lifecycle tracking.
    // Lifecycle = ACP session/invocation (this generator) — GC'd when invoke() returns.
    let acpState = createAcpSessionState();

    // Window 1: pre-aborted signal short-circuits immediately
    if (options?.signal?.aborted) {
      if (isExpectedUserCancelSignal(options.signal)) {
        log.info(
          { ...ctx, errorCode: 'canceled', reason: options.signal.reason, phase: 'pre_start' },
          'ACP invocation cancelled by user',
        );
      } else {
        yield {
          type: 'error',
          catId: this.catId,
          error: 'prompt_failure: aborted before start',
          errorCode: 'prompt_failure',
          metadata,
          timestamp: Date.now(),
        };
      }
      yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
      return;
    }

    // Direct internal callers admit here; the Host path supplies its earlier frozen choices.
    const nativeTool = options?.executionPreferences
      ? options.executionPreferences.configurationSource === 'native_tool'
      : catRegistry.tryGet(this.catId)?.config.configurationSource === 'native_tool';
    const preferences = {
      model: nativeTool ? (options?.executionPreferences?.model ?? getCatModel(this.catId)) || undefined : undefined,
      effort: nativeTool
        ? (options?.reasoningEffortOverride ?? options?.executionPreferences?.effort ?? getCatEffort(this.catId)) ||
          undefined
        : undefined,
    };
    const cwd = options?.workingDirectory ?? this.projectRoot;
    let boundAgyResume: AgentServiceOptions['nativeSessionBinding'];
    let lease: AcpLease | null = null;
    let invokeServers: AcpMcpServer[];
    let pluginMcpCurrentness: AgentServiceOptions['frozenAcpMcpCurrentness'];
    let preparingMcp = true;
    try {
      const captured = options?.frozenAcpMcpServers
        ? {
            frozenAcpMcpServers: options.frozenAcpMcpServers,
            frozenAcpMcpIssues: options.frozenAcpMcpIssues,
            frozenAcpMcpCurrentness: options.frozenAcpMcpCurrentness,
          }
        : await this.captureInvocationOptions({ workingDirectory: options?.workingDirectory });
      invokeServers = captured.frozenAcpMcpServers;
      pluginMcpCurrentness = captured.frozenAcpMcpCurrentness;
      if (captured.frozenAcpMcpIssues?.length) {
        const unavailable = captured.frozenAcpMcpIssues.map(({ capabilityId }) => capabilityId).join(', ');
        const content = `可选插件能力暂不可用：${unavailable}。其他工具不受本次限制；任务需要这些能力时请明确说明不可用，不得声称已执行。`;
        yield { type: 'system_info', catId: this.catId, content, timestamp: Date.now() };
        prompt = `${prompt}\n\n[Host 工具状态]\n${content}`;
      }
      options?.signal?.throwIfAborted();
      preparingMcp = false;
      const { userId: resumeUserId, threadId: resumeThreadId } = options?.auditContext ?? {};
      if (
        this.antigravity &&
        options?.agyAcpRecovery &&
        options.sessionId &&
        options.hostSessionId &&
        options.nativeSessionBinding?.carrier === 'agy_acp' &&
        !options.toolExecutionPolicy &&
        resumeUserId &&
        resumeThreadId
      ) {
        await prepareAgyAcpResume(
          options.agyAcpRecovery,
          {
            userId: resumeUserId,
            threadId: resumeThreadId,
            hostSessionId: options.hostSessionId,
            memberId: this.catId,
            sessionId: options.sessionId,
            workspaceRoot: cwd,
            profileHome: this.antigravity.profileHome,
            expectedBinding: options.nativeSessionBinding,
          },
          this.antigravity.profile,
          options.signal,
        );
        boundAgyResume = options.nativeSessionBinding;
      }
      options?.signal?.throwIfAborted();
      const retirementDeadline = AbortSignal.timeout(ACP_RETIREMENT_ADMISSION_WAIT_MS);
      lease = await this.pool.acquire(this.poolKey, {
        sessionId: options?.sessionId,
        retirementSignal: options?.signal ? AbortSignal.any([options.signal, retirementDeadline]) : retirementDeadline,
        retirementObservation: invocationId ? { invocationId, deadline: retirementDeadline } : undefined,
      });
    } catch (err) {
      if (isExpectedUserCancelSignal(options?.signal)) {
        log.info(
          {
            ...ctx,
            errorCode: 'canceled',
            reason: options?.signal?.reason,
            phase: preparingMcp ? 'mcp_prepare' : 'pool_acquire',
          },
          'ACP invocation cancelled by user',
        );
        yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      const errorCode = options?.signal?.aborted ? 'prompt_failure' : preparingMcp ? 'mcp_pollution' : 'init_failure';
      log.error({ ...ctx, err: errMsg, errorCode }, 'ACP preparation failure');
      yield {
        type: 'error',
        catId: this.catId,
        error: `${errorCode}: ${errMsg}`,
        errorCode,
        metadata,
        timestamp: Date.now(),
      };
      yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
      return;
    }

    const leaseId = randomUUID();
    // Pool returns AcpPoolClient; we know it's actually an AcpClient with full protocol methods
    const client = lease.client as unknown as {
      newSession(
        cwd: string,
        mcpServers?: AcpMcpServer[],
        meta?: Record<string, unknown>,
      ): Promise<AcpNewSessionResult>;
      loadSession(
        sessionId: string,
        cwd: string,
        mcpServers?: AcpMcpServer[],
        meta?: Record<string, unknown>,
      ): Promise<AcpNewSessionResult>;
      resumeSession(
        sessionId: string,
        cwd: string,
        mcpServers: AcpMcpServer[],
        meta?: Record<string, unknown>,
      ): Promise<AcpNewSessionResult>;
      setSessionPermissionHandler(sessionId: string, handler?: AcpPermissionHandler): void;
      readonly agentCapabilities?: AcpInitializeResult['agentCapabilities'];
      readonly isDsh?: boolean;
      readonly spawnContext?: SpawnContextCarrier['spawnContext'];
      setSessionConfigOption(sessionId: string, configId: string, value: string): Promise<unknown>;
      setSessionModel(sessionId: string, modelId: string): Promise<void>;
      closeSession(sessionId: string): Promise<void>;
      setSessionRequestHandler(
        sessionId: string,
        handler: ((request: { id: string | number; params?: unknown }) => Promise<Record<string, unknown>>) | undefined,
      ): void;
      cancelSession(sessionId: string): void;
      promptStream(
        sessionId: string,
        input: AcpPromptInput,
        options?: { timeoutMs?: number; idleWarningMs?: number; idleStallMs?: number },
      ): AsyncGenerator<import('./types.js').AcpSessionUpdate>;
      onCapacity(fn: (signal: AcpCapacitySignal) => void): void;
      offCapacity(fn: (signal: AcpCapacitySignal) => void): void;
      readonly recentCapacitySignal: AcpCapacitySignal | null;
      clearRecentCapacitySignal(): void;
      close?(): Promise<void>;
      /** True when the latest prompt received a final RPC response, including a provider error. */
      hasPromptFinalResponse?(sessionId: string): boolean;
      readonly promptCapabilities?: AcpPromptCapabilities;
    };
    let sessionId: string | undefined;
    let promptPhase: PromptPhase = 'not_started';
    let sessionSetupComplete = false;
    let initializationRecoveryUsed = false;
    // Only the original admitted activations may remove their own selected servers.
    // This never reads new settings, adds a server or follows a repaired activation.
    const removeUnavailablePluginMcp = () => {
      const scoped = options?.toolExecutionPolicy?.mode === 'plugin_native';
      const requiredServer = scoped ? options.pluginNativeLaunch?.server.name : undefined;
      if (scoped && !requiredServer) return undefined;
      const unavailable = pluginMcpCurrentness?.filter(
        (entry) =>
          !entry.isCurrent() &&
          entry.capabilityId.replaceAll(':', '__') !== requiredServer &&
          invokeServers.some(
            (server) =>
              'hostSource' in server &&
              server.hostSource === 'plugin' &&
              server.name === entry.capabilityId.replaceAll(':', '__'),
          ),
      );
      if (!unavailable?.length) return undefined;
      const names = new Set(unavailable.map(({ capabilityId }) => capabilityId.replaceAll(':', '__')));
      invokeServers = invokeServers.filter(
        (server) => !('hostSource' in server && server.hostSource === 'plugin' && names.has(server.name)),
      );
      const content = `可选插件能力暂不可用：${unavailable.map(({ capabilityId }) => capabilityId).join(', ')}。任务需要这些能力时请明确说明不可用，不得声称已执行。`;
      prompt = `${prompt}\n\n[Host 工具状态]\n${content}`;
      return { type: 'system_info' as const, catId: this.catId, content, timestamp: Date.now() };
    };
    // #1838: an abnormal terminal is held until lease.release reports whether this release actually
    // stopped the carrier. Emitting it earlier would mark an unknown stop even when the pool then
    // completes a controlled close, suppressing the cancel terminal the route must broadcast.
    let deferredTerminal: { metadata: MessageMetadata; unconfirmed: boolean } | undefined;
    /** F306 Phase C: iCode ask-user bridge active for this turn. */
    let requestInputBridge: AcpRequestInputBridge | null = null;
    let dshTurn: DshTurnInput | undefined;
    let agyActive = true;
    let permissionLifetime: AbortController | undefined;
    let permissionHandler: AcpPermissionHandler | undefined;
    const requiresProviderShutdown = () => promptPhase === 'locally_terminated_unacknowledged';

    const sealActivePromptSession = (activeSessionId: string): boolean => {
      if (promptPhase !== 'active_unacknowledged') return false;
      promptPhase = 'locally_terminated_unacknowledged';
      const sessionIds = new Set([activeSessionId, options?.sessionId].filter((id): id is string => Boolean(id)));
      for (const id of sessionIds) this.pool.sealSession?.(this.poolKey, id);
      return true;
    };
    const cancelActivePromptSession = (activeSessionId: string): boolean => {
      if (!sealActivePromptSession(activeSessionId)) return false;
      client.cancelSession(activeSessionId);
      return true;
    };
    const markPromptAcknowledged = () => {
      if (promptPhase === 'active_unacknowledged') promptPhase = 'provider_acknowledged';
    };
    // #1838: only the final prompt RPC response proves this turn's provider work ended. An abort,
    // timeout or stream failure can leave the upstream prompt running (session/cancel is a
    // notification; lease release and iterator return are not stop receipts), so the Host must
    // keep the physical stop unknown. A prompt that never left the Host owns no writer.
    const promptStopUnconfirmed = () =>
      promptPhase === 'active_unacknowledged' || promptPhase === 'locally_terminated_unacknowledged';

    // Per-invoke capacity listener — covers the entire invoke lifecycle (newSession + prompt + grace).
    // This is intentionally invoke-level, not prompt-level: capacity is a provider-level property
    // (same process = same API key = same quota), so signals from any phase are relevant.
    let capacitySignal: AcpCapacitySignal | null = null;
    let capacityWarningYielded = false; // F149: dedup — at most one warning per invoke
    const onCapacity = (signal: AcpCapacitySignal) => {
      capacitySignal = signal;
    };
    client.onCapacity(onCapacity);

    // Abort handler: cancels the specific session, not the shared client
    const onAbort = options?.signal
      ? () => {
          const phaseAtAbort = promptPhase;
          const cancelledActivePrompt = sessionId ? cancelActivePromptSession(sessionId) : false;
          log.info({ ...ctx, sessionId, phaseAtAbort, cancelledActivePrompt }, 'ACP invocation abort signal observed');
        }
      : undefined;
    if (onAbort && options?.signal) {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }

    let promptStreamStartedAt = 0;
    let eventCount = 0;
    // Circuit breaker: compaction auto-continue loop detection.
    // After scratchpad is detected by the transformer, count events still arriving.
    // If they exceed the threshold, OpenCode is in a compaction → auto-continue loop.
    let scratchpadSuppressedEvents = 0;
    const MAX_SCRATCHPAD_SUPPRESSED_EVENTS = 50;

    try {
      const agy = this.antigravity
        ? await prepareAgyAcpSession({
            config: this.antigravity,
            catId: this.catId as string,
            model: this.modelName,
            cwd,
            capabilities: client.agentCapabilities,
            options,
          })
        : undefined;
      if (agy && options?.sessionId && lease.canResumeRequestedSession === false)
        throw new Error('AGY ACP session is sealed; start a new session explicitly');
      // Read once before any session/prompt. All retries reuse the same complete image bytes.
      const imageBlocks = await readAcpImageBlocks(
        options?.contentBlocks,
        client.promptCapabilities,
        options?.signal,
        options?.uploadDir,
        options?.resolveTrustedImagePath,
      );
      // Per-invocation: merge callbackEnv into cat-cafe* MCP servers so callback tools
      // (multi_mention, post_message, etc.) get CAT_CAFE_API_URL / token / invocationId.
      // #1099 review P1: the credential refresh file is SESSION-scoped — the nonce path
      // is decided before session/new (MCP subprocess env freezes at session creation),
      // and resume rewrites the same file with fresh creds. A superseded process keeps
      // its own file, which stops updating — its late callbacks fail registry.isLatest().
      const unavailableBeforeSetup = removeUnavailablePluginMcp();
      if (unavailableBeforeSetup) yield unavailableBeforeSetup;
      // ACP clients that explicitly advertise no HTTP MCP transport (the Pi
      // bridge declares http:false) cannot accept the shared member gateway.
      // Keep managed cat-cafe servers on stdio for them.
      const supportsHttpMcp = supportsHttpMcpTransport(client.agentCapabilities?.mcpCapabilities);
      const buildSessionConfig = async (preparedCreds: PreparedCredentialEnv | null) => {
        options?.signal?.throwIfAborted();
        const invocationBound = isInvocationBoundMcpLaunch(options?.callbackEnv);
        if (agy && options?.callbackEnv?.CAT_CAFE_INVOCATION_ID && !preparedCreds && !invocationBound)
          throw new Error('AGY ACP invocation credentials could not be prepared');
        const sessionCallbackEnv = invocationBound
          ? options?.callbackEnv
          : (preparedCreds?.env ?? options?.callbackEnv);
        if (this.protocolAdapter === 'icode') {
          // F306 Phase B: route cat-cafe tool families through the member gateway
          // HTTP overlay carrying THIS turn's invocation credentials. iCode rejects
          // client-injected stdio servers and persisted sessions take the overlay
          // on both session/new and session/load (per-turn credential rotation).
          const materialized = materializeIcodeSessionMcpServers(invokeServers, sessionCallbackEnv);
          const hasOverlay = materialized.servers.some((s) => s.name === 'cat-cafe-member');
          if (materialized.gatewayRouted.length > 0 && !hasOverlay) {
            log.warn(
              { ...ctx, requested: materialized.gatewayRouted },
              'ACP icode adapter could not build the member gateway overlay (callback credentials missing) — tools unavailable this turn',
            );
          }
          if (materialized.droppedStdio.length > 0) {
            log.warn(
              { ...ctx, dropped: materialized.droppedStdio },
              'ACP icode adapter dropped non-cat-cafe stdio MCP servers — iCode only accepts remote overlays',
            );
          }
          return {
            mcpServers: materialized.servers,
            envDiag: callbackEnvDiagnostic(sessionCallbackEnv),
          };
        }
        const mcpServers = await materializeSessionMcpServers(
          invokeServers,
          sessionCallbackEnv,
          Boolean(agy),
          supportsHttpMcp,
        );
        options?.signal?.throwIfAborted();
        return { mcpServers, envDiag: callbackEnvDiagnostic(sessionCallbackEnv) };
      };
      let sessionMcpServers: AcpMcpServer[] = invokeServers;
      let envDiag = callbackEnvDiagnostic(options?.callbackEnv);
      // Session reuse: if options.sessionId is provided (from session chain), try to
      // reuse the existing ACP session for multi-turn memory. The agent keeps conversation
      // history server-side, so reusing the session avoids "amnesia" across turns.
      let resumeDisposition: ResumeDisposition = options?.sessionId
        ? lease.canResumeRequestedSession === false
          ? 'sealed_fresh'
          : 'resume_requested'
        : 'fresh_without_resume';
      const resumeSessionId = resumeDisposition === 'resume_requested' ? options?.sessionId : undefined;
      if (resumeDisposition === 'sealed_fresh') {
        log.warn(
          { ...ctx, sealedSessionId: options?.sessionId },
          'ACP cancelled session is sealed; creating a fresh replacement session',
        );
      }

      const modelSelectionFailure = (errorMsg: string): AgentMessage[] => [
        {
          type: 'error',
          catId: this.catId,
          error: `model_selection_failed: ${errorMsg}`,
          errorCode: 'model_selection_failed',
          metadata,
          timestamp: Date.now(),
        },
        { type: 'done', catId: this.catId, metadata, timestamp: Date.now() },
      ];

      let nativeDefaults: { model?: string; effort?: string } = {};
      if (nativeTool && resumeSessionId && !client.isDsh && !boundAgyResume) {
        nativeDefaults = await defaultsForNativeResume(client, cwd, preferences, () => client.newSession(cwd, []));
      }
      const configureNative = async (session: AcpNewSessionResult, fresh = false) => {
        if (!nativeTool) return;
        if (client.isDsh) {
          const defaultModel =
            this.dshDefaultModel ??
            (!fresh &&
            this.dshDefaultsLaunch &&
            client.spawnContext &&
            (preferences.model === undefined || preferences.effort === undefined)
              ? readDshNativeDefaultModel(this.dshDefaultsLaunch, client.spawnContext.env)
              : undefined);
          const scope = JSON.stringify([
            this.catId,
            this.poolKey.providerProfile,
            cwd,
            options?.auditContext?.userId,
            options?.executionAccount?.accountRef,
            session.sessionId,
          ]);
          const configured = await configureDshNativeSession(client, session, scope, preferences, fresh, defaultModel);
          adoptObservedNativeModel(reportedSessionModel(configured));
          return;
        }
        if (fresh) nativeDefaults = await captureNativeDefaults(client, session, cwd, preferences.model);
        const configured = await applySessionConfiguration(client, session, {
          model: preferences.model || nativeDefaults.model,
          effort: preferences.effort || nativeDefaults.effort,
        });
        adoptObservedNativeModel(reportedSessionModel(configured));
      };
      let resumedSession: AcpNewSessionResult | undefined;
      if (resumeSessionId) {
        const resumeCreds = isInvocationBoundMcpLaunch(options?.callbackEnv)
          ? null
          : agy
            ? await prepareSessionCredentialFile(options?.callbackEnv, resumeSessionId)
            : resolveSessionCredentialFile(options?.callbackEnv, resumeSessionId);
        const resumeConfig = await buildSessionConfig(resumeCreds);
        // iCode: the per-turn overlay (externals + member gateway with fresh
        // credentials) is re-injected on load — the previous turn's live
        // instance was closed, so the rebuild takes the new overlay instead of
        // the stored, now-dead credentials.
        const resumeOverlayServers = resumeConfig.mcpServers;
        try {
          log.info(
            {
              ...ctx,
              sessionId: resumeSessionId,
              cwd,
              mcpCount: resumeOverlayServers.length,
              ...resumeConfig.envDiag,
            },
            'ACP session resume: loading existing session',
          );
          const session = agy?.resume
            ? await client.resumeSession(resumeSessionId, cwd, resumeOverlayServers, agy.meta)
            : await client.loadSession(resumeSessionId, cwd, resumeOverlayServers, agy?.meta);
          if (agy && session.sessionId && session.sessionId !== resumeSessionId)
            throw new Error('AGY ACP restored a different session ID');
          if (agy) await selectAgyAcpModel(client, session, resumeSessionId, this.modelName);
          resumedSession = session;
          sessionId = session.sessionId || resumeSessionId;
          this.pool.rememberSession?.(this.poolKey, sessionId, lease);
          if (sessionId !== resumeSessionId) this.pool.rememberSession?.(this.poolKey, resumeSessionId, lease);
          if (resumeCreds) {
            await writeSessionCredentialFile(options?.callbackEnv, resumeCreds.path);
            bindSessionCredentialFile(sessionId, resumeCreds.path);
            if (sessionId !== resumeSessionId) bindSessionCredentialFile(resumeSessionId, resumeCreds.path);
          }
          sessionMcpServers = resumeConfig.mcpServers;
          envDiag = resumeConfig.envDiag;
          metadata.sessionId = sessionId;
          resumeDisposition = 'resumed';
          log.info({ ...ctx, sessionId, requestedSessionId: resumeSessionId }, 'ACP session resume completed');
          if (this.protocolAdapter === 'icode') {
            const modelError = await this.applyIcodeSessionModel(client, sessionId);
            if (modelError) {
              log.error(
                { ...ctx, sessionId, model: this.sessionModel, err: modelError },
                'ACP icode model selection failed after resume',
              );
              for (const msg of modelSelectionFailure(modelError)) yield msg;
              return;
            }
          }
        } catch (err) {
          if (agy || err instanceof AcpSessionBindingError || options?.signal?.aborted) throw err;
          // The existing resume -> fresh fallback uses the same one-shot budget.
          initializationRecoveryUsed = true;
          const unavailable = removeUnavailablePluginMcp();
          if (unavailable) yield unavailable;
          resumeDisposition = 'load_failed_fresh';
          const errorMsg = err instanceof Error ? err.message : String(err);
          log.warn(
            { ...ctx, sessionId: resumeSessionId, cwd, err: errorMsg },
            'ACP session resume failed; creating a fresh session',
          );
        }
      }

      // Configuration rejection is not a load failure: preserve the resumed history.
      if (resumedSession) {
        await configureNative(resumedSession);
      }

      if (resumeDisposition !== 'resumed') {
        const freshCreds = isInvocationBoundMcpLaunch(options?.callbackEnv)
          ? null
          : await prepareSessionCredentialFile(options?.callbackEnv);
        let freshConfig = await buildSessionConfig(freshCreds);
        sessionMcpServers = freshConfig.mcpServers;
        envDiag = freshConfig.envDiag;
        log.info(
          { ...ctx, cwd, promptLen: prompt.length, mcpCount: sessionMcpServers.length, ...envDiag },
          'ACP newSession starting',
        );
        let session: AcpNewSessionResult;
        try {
          session = await client.newSession(cwd, sessionMcpServers, agy?.meta);
        } catch (error) {
          if (initializationRecoveryUsed || options?.signal?.aborted) throw error;
          const unavailable = removeUnavailablePluginMcp();
          if (!unavailable) throw error;
          initializationRecoveryUsed = true;
          yield unavailable;
          freshConfig = await buildSessionConfig(freshCreds);
          sessionMcpServers = freshConfig.mcpServers;
          envDiag = freshConfig.envDiag;
          session = await client.newSession(cwd, sessionMcpServers, agy?.meta);
        }
        await configureNative(session, true);
        sessionId = session.sessionId;
        if (agy) await selectAgyAcpModel(client, session, sessionId, this.modelName);
        this.pool.rememberSession?.(this.poolKey, sessionId, lease);
        if (freshCreds) bindSessionCredentialFile(sessionId, freshCreds.path);
        metadata.sessionId = sessionId;
        log.info({ ...ctx, sessionId }, 'ACP newSession completed');

        const sessionModel = this.sessionModel;
        if (this.protocolAdapter === 'icode') {
          const modelError = await this.applyIcodeSessionModel(client, sessionId);
          if (modelError) {
            log.error(
              { ...ctx, sessionId, model: this.sessionModel, err: modelError },
              'ACP icode model selection failed',
            );
            for (const msg of modelSelectionFailure(modelError)) yield msg;
            return;
          }
        } else {
          const modelConfig = !agy && sessionModel ? resolveSessionModelConfigOption(session, sessionModel) : null;
          if (!nativeTool && modelConfig && sessionModel) {
            try {
              await client.setSessionConfigOption(sessionId, modelConfig.configId, sessionModel);
              log.info({ ...ctx, sessionId, model: this.sessionModel }, 'ACP session model selected');
            } catch (err) {
              if (agy) throw err;
              const errorMsg = err instanceof Error ? err.message : String(err);
              log.warn(
                { ...ctx, sessionId, model: this.sessionModel, err: errorMsg },
                'ACP session model selection failed — continuing with agent default',
              );
            }
          }
        }
      }

      // At this point sessionId is always defined (resume or newSession path).
      // TS control-flow can't prove it across the if/else — assert for downstream usage.
      if (!sessionId) throw new Error('ACP invariant: sessionId must be set after session setup');
      const bindPermission = (providerSessionId: string) => {
        const requiresHumanApproval =
          this.executionApproval === 'ask_user' ||
          (this.antigravity !== undefined && this.antigravity.profile.autoApprove !== true);
        const guard = agy
          ? createAgyAcpPermissionHandler({
              sessionId: providerSessionId,
              workspace: agy.binding.workspaceRoot,
              profileHome: agy.binding.profileHome,
              autoApprove: this.antigravity?.profile.autoApprove === true,
              delegateApprovalToHost: requiresHumanApproval,
              readOnly: agy.readOnly,
              mcpServers: sessionMcpServers.map((server) => server.name),
              isActive: () => agyActive && promptPhase === 'active_unacknowledged' && !options?.signal?.aborted,
            })
          : undefined;
        if (requiresHumanApproval) {
          permissionLifetime?.abort('provider_cancelled');
          permissionLifetime = new AbortController();
          const audit = options?.auditContext;
          permissionHandler = createAcpPermissionHandler({
            mode: 'ask_user',
            sessionId: providerSessionId,
            guard,
            defaultDecision: this.defaultPermissionDecision,
            ...(audit
              ? {
                  owner: {
                    userId: audit.userId,
                    threadId: audit.threadId,
                    catId: audit.catId,
                    invocationId: audit.invocationId,
                  },
                }
              : {}),
            port: options?.runtimeInteractionPort,
            signal: options?.signal
              ? AbortSignal.any([options.signal, permissionLifetime.signal])
              : permissionLifetime.signal,
            isActive: () => agyActive && promptPhase === 'active_unacknowledged',
          });
          client.setSessionPermissionHandler(providerSessionId, permissionHandler);
        } else if (guard) client.setSessionPermissionHandler(providerSessionId, guard);
        // Reset the previous turn's cancelled handler if this member changed back to auto.
        else client.setSessionPermissionHandler?.(providerSessionId);
      };
      bindPermission(sessionId);

      const runtimeInteractionPort = options?.runtimeInteractionPort;
      const auditContext = options?.auditContext;
      if (this.protocolAdapter === 'icode' && runtimeInteractionPort && auditContext) {
        requestInputBridge = createAcpRequestInputBridge({
          owner: {
            userId: auditContext.userId,
            threadId: auditContext.threadId,
            catId: auditContext.catId,
            invocationId: auditContext.invocationId,
          },
          port: runtimeInteractionPort,
          providerSessionId: sessionId,
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        const bridge = requestInputBridge;
        client.setSessionRequestHandler(sessionId, (request) => bridge.handle(request));
        log.info({ ...ctx, sessionId }, 'ACP icode request_input bridged to runtime interaction port');
      }

      sessionSetupComplete = true;
      // Window 2: abort may have fired during newSession
      if (options?.signal?.aborted) {
        if (isExpectedUserCancelSignal(options.signal)) {
          log.info(
            { ...ctx, errorCode: 'canceled', reason: options.signal.reason, phase: 'session_setup', sessionId },
            'ACP invocation cancelled by user',
          );
        } else {
          yield {
            type: 'error',
            catId: this.catId,
            error: 'prompt_failure: aborted during session setup',
            errorCode: 'prompt_failure',
            metadata,
            timestamp: Date.now(),
          };
        }
        yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
        return;
      }

      yield {
        type: 'session_init',
        catId: this.catId,
        sessionId,
        ephemeralSession: false,
        ...(agy ? { nativeSessionBinding: boundAgyResume ?? { ...agy.binding, cliSessionId: sessionId } } : {}),
        metadata,
        timestamp: Date.now(),
      };

      // Window 3: consumer may abort during the yield above
      if (options?.signal?.aborted) {
        yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
        return;
      }

      // Prepend system prompt (ACP agents have no system prompt flag).
      // Any resumed turn that had to create a fresh session lost the identity it
      // expected session memory to carry, so restore the fallback exactly once.
      const restoresResumeIdentity = resumeDisposition === 'load_failed_fresh' || resumeDisposition === 'sealed_fresh';
      const fallbackSystemPrompt =
        restoresResumeIdentity && options?.resumeFallbackSystemPrompt ? options.resumeFallbackSystemPrompt : undefined;
      const effectivePrompt = agy
        ? prompt
        : options?.systemPrompt
          ? `${options.systemPrompt}\n\n${prompt}`
          : fallbackSystemPrompt
            ? `${fallbackSystemPrompt}\n\n${prompt}`
            : prompt;

      // Window 4: onAbort listener covers the duration of promptStream
      // Kimi's cause must be a record appended after this boundary, not a clock guess.
      const kimiBoundary = await this.captureKimiBoundary(client, sessionId, cwd);
      promptStreamStartedAt = Date.now();
      // Prompt digest: length + hash only (snippets gated by AUDIT_LOG_INCLUDE_PROMPT_SNIPPETS)
      const promptDigest = createPromptDigest(effectivePrompt);
      // The pool idle TTL governs warm processes, not an active member turn.
      // MemberOutputTimeout is the sole no-output deadline for this invocation.
      const promptStreamOpts = {
        idleStallMs: 0,
        timeoutMs: 0,
      };
      // Busy-retry phase tracking: attempts re-mark the prompt active; the
      // backoff window downgrades to busy_backoff so abort cannot cancel/seal
      // the agent-internal turn we are waiting out.
      const busyRetryHooks = {
        beforeAttempt: async (busyAttempt: number) => {
          const preparedRequest: PreparedProviderRequestV1 = Object.freeze({
            v: 1,
            ...(busyAttempt > 0 ? { boundaryReason: 'provider_busy' as const } : {}),
            message: Object.freeze({ body: effectivePrompt }),
            nativeInstructions: Object.freeze(
              agy ? [{ body: agy.body, injectionDecision: 'antigravity_native_system_append' }] : [],
            ),
            runtime: Object.freeze({
              provider: this.providerName,
              carrier: 'acp',
              ...(this.modelName ? { model: this.modelName } : {}),
              protocol: 'acp',
            }),
            tools: declaredUnknownToolSurface(sessionMcpServers),
            providerNativeVisibility: 'unknown' as const,
          });
          await options?.beforeProviderLaunch?.(preparedRequest);
        },
        onAttemptStart: () => {
          promptPhase = 'active_unacknowledged';
        },
        onBackoff: () => {
          promptPhase = 'busy_backoff';
        },
        onAbandoned: () => {
          if (sessionId) cancelActivePromptSession(sessionId);
        },
      };
      log.info({ ...ctx, sessionId, promptDigest, idleTtlMs: this.idleTtlMs }, 'ACP promptStream starting');
      eventCount = 0;
      let hasResponseOutput = false;
      if (this.dshTurnInput) {
        const dshClient = lease.client as unknown as AcpClient;
        const capability = await dshClient.probeTurnBridge();
        if (options?.signal?.aborted) {
          yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
          return;
        }
        const bridgeSteerAvailable = capability?.steer === true && capability.nativeTurns === true;
        if (bridgeSteerAvailable && options?.activeRunDispatch)
          dshTurn = new DshTurnInput(dshClient, sessionId, options);
      }
      promptPhase = 'active_unacknowledged';
      for await (const event of this.promptStreamWithBusyRetry(
        client,
        sessionId,
        withAcpImages(effectivePrompt, imageBlocks),
        promptStreamOpts,
        ctx,
        options?.signal,
        busyRetryHooks,
      )) {
        this.observeUsageTelemetry(event);
        // F149: Capacity signal injected by AcpClient.promptStream from stderr.
        // Breaks through zero-event stalls where the old listener-only path couldn't.
        if (event.update?.sessionUpdate === 'provider_capacity_signal') {
          if (!capacityWarningYielded) {
            capacityWarningYielded = true;
            capacitySignal = { message: event.update.message as string, timestamp: event.update.timestamp as number };
            log.info({ ...ctx, sessionId }, 'ACP capacity warning yielded to frontend (stream)');
            yield makeCapacityWarning(this.catId, this.providerName, capacitySignal, metadata);
          }
          continue; // Not a real ACP event — don't count, don't transform
        }
        // F149: Stream idle warning injected by AcpClient idle watchdog.
        // #1203: Internal telemetry only — in the zero-first-event case this
        // fires before any reply exists, making the '已开始回复但后续停滞' bubble
        // factually wrong. The terminal stall still errors via AcpStreamIdleError.
        if (event.update?.sessionUpdate === 'stream_idle_warning') {
          log.info(
            { ...ctx, sessionId, idleSinceMs: event.update.idleSinceMs },
            'Stream idle warning (suppressed — internal telemetry)',
          );
          continue; // Not a real ACP event — don't count, don't transform
        }
        // Tool wait warning — agent is waiting for MCP tool result, idle is expected.
        // #1203: Internal watchdog telemetry only — the CLI shows no such bubble,
        // so don't surface one in chat. The client-side watchdog + stall ceiling
        // still protect against genuinely hung tools.
        if (event.update?.sessionUpdate === 'stream_tool_wait_warning') {
          log.info(
            { ...ctx, sessionId, idleSinceMs: event.update.idleSinceMs },
            'Stream tool wait warning (idle suppressed — tool executing)',
          );
          continue;
        }
        // F149: Fallback — capacity signal captured before promptStream started
        // (e.g. during newSession), surfaced on first real event
        if (capacitySignal && !capacityWarningYielded) {
          capacityWarningYielded = true;
          log.info({ ...ctx, sessionId }, 'ACP capacity warning yielded to frontend (pre-stream fallback)');
          yield makeCapacityWarning(this.catId, this.providerName, capacitySignal, metadata);
        }
        eventCount++;
        if (eventCount === 1) {
          const firstEventLatencyMs = Date.now() - promptStreamStartedAt;
          log.info({ ...ctx, sessionId, firstEventLatencyMs }, 'ACP first event received');
        }
        // F197: transformAcpEvent may return AgentMessage | AgentMessage[] | null
        // (Gemini v0.36 single-event with status=completed splits into [tool_use, tool_result])
        const result = transformAcpEvent(event, this.catId, metadata, acpState);

        // Circuit breaker: OpenCode compaction auto-continue loop detection.
        // When the transformer detects compaction scratchpad output, it suppresses
        // subsequent text chunks (returns null). If events keep flowing after detection,
        // OpenCode is stuck in a compaction → auto-continue loop. Cancel the session
        // after a threshold to stop burning tokens.
        if (acpState.scratchpadDetected) {
          scratchpadSuppressedEvents++;
          if (scratchpadSuppressedEvents >= MAX_SCRATCHPAD_SUPPRESSED_EVENTS) {
            log.error(
              { ...ctx, sessionId, eventCount, scratchpadSuppressedEvents },
              'ACP compaction auto-continue loop detected — cancelling session',
            );
            cancelActivePromptSession(sessionId);
            throw new Error(
              `ACP compaction auto-continue loop cancelled after ${scratchpadSuppressedEvents} suppressed events`,
            );
          }
        }

        if (!result) continue;
        hasResponseOutput ||= (Array.isArray(result) ? result : [result]).some(hasAcpResponseOutput);
        if (Array.isArray(result)) {
          for (const msg of result) yield msg;
        } else {
          yield result;
        }
      }
      markPromptAcknowledged();
      log.info({ ...ctx, sessionId, eventCount }, 'ACP promptStream completed');

      // Kimi can settle a known provider failure as a fast, empty end_turn. Read
      // that terminal BEFORE the #1091 empty-resume recovery: an explicit failure
      // must never be replayed or replaced by a retry guess. The result is reused
      // below, so this turn reads the ledger once.
      const kimiOutcome = await this.kimiTurnOutcomeFor(client, sessionId, cwd, kimiBoundary);
      if (kimiOutcome?.kind === 'failed' && !options?.signal?.aborted) {
        const pendingThinking = flushAcpThinking(acpState, this.catId, metadata);
        if (pendingThinking) yield pendingThinking;
        throw new AcpTerminalFailureError(this.providerName, kimiOutcome.failure, hasResponseOutput);
      }

      // #1091: Zero-event resume detection. Some ACP providers (e.g. kimi) return
      // success from session/load but don't actually restore conversation context.
      // The subsequent promptStream produces zero content events and exits immediately.
      // Detect this and retry with a fresh session so the cat isn't silently dead.
      const promptElapsedMs = Date.now() - promptStreamStartedAt;
      const RESUME_EMPTY_THRESHOLD_MS = 3_000;
      if (agy && eventCount === 0) throw new Error('AGY ACP returned an empty turn; no automatic replay was attempted');
      if (
        !client.isDsh &&
        resumeDisposition === 'resumed' &&
        eventCount === 0 &&
        promptElapsedMs < RESUME_EMPTY_THRESHOLD_MS
      ) {
        log.warn(
          { ...ctx, sessionId, promptElapsedMs },
          '#1091: ACP resumed session produced zero events in <3s — retrying with fresh session',
        );
        // Create fresh session and retry promptStream once (not recursive — single retry)
        promptPhase = 'not_started';
        const replacedSessionId = sessionId; // captured: `sessionId` is repointed below
        try {
          const retryCreds = isInvocationBoundMcpLaunch(options?.callbackEnv)
            ? null
            : await prepareSessionCredentialFile(options?.callbackEnv);
          const retryConfig = await buildSessionConfig(retryCreds);
          const freshSession = await client.newSession(cwd, retryConfig.mcpServers);
          await configureNative(freshSession, true);
          const freshSessionId = freshSession.sessionId;
          this.pool.rememberSession?.(this.poolKey, freshSessionId, lease);
          // Replacement retry is a NEW ACP session, so it must get a fresh
          // credential file path. Reusing the failed resume path would let the
          // dead session read future replacement-session credentials.
          if (retryCreds) bindSessionCredentialFile(freshSessionId, retryCreds.path);
          metadata.sessionId = freshSessionId;
          // Repoint the outer sessionId so the abort handler cancels the fresh
          // session, not the dead resumed one.
          sessionId = freshSessionId;
          if (dshTurn && options) {
            await dshTurn.dispose();
            dshTurn = new DshTurnInput(lease.client as unknown as AcpClient, freshSessionId, options);
          }

          // The replacement session must serve ask_user too. Rebind the
          // request_input bridge to the fresh session, clear the replaced
          // session's handler (a late request must never reach a finished
          // invocation), and close the replaced live instance so the next
          // turn's session/load can re-inject the per-turn overlay.
          if (permissionHandler) {
            client.setSessionPermissionHandler(replacedSessionId, (_request, respond) => respond({ cancelled: true }));
            bindPermission(freshSessionId);
          }
          if (requestInputBridge) {
            const bridge = requestInputBridge;
            client.setSessionRequestHandler(replacedSessionId, undefined);
            bridge.setProviderSessionId(freshSessionId);
            client.setSessionRequestHandler(freshSessionId, (request) => bridge.handle(request));
          }
          if (this.protocolAdapter === 'icode') {
            try {
              await client.closeSession(replacedSessionId);
              log.info(
                { ...ctx, sessionId: replacedSessionId },
                'ACP icode replaced resumed session closed before retry replacement',
              );
            } catch (err) {
              log.warn(
                { ...ctx, sessionId: replacedSessionId, err: err instanceof Error ? err.message : String(err) },
                'ACP icode best-effort close of the replaced resumed session failed',
              );
            }
          }

          // Abort may have fired during the fresh newSession (mirrors Window 2)
          if (options?.signal?.aborted) {
            yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
            return;
          }

          // Apply session model if configured
          const sessionModel = this.sessionModel;
          if (this.protocolAdapter === 'icode') {
            const modelError = await this.applyIcodeSessionModel(client, freshSessionId);
            if (modelError) {
              log.error(
                { ...ctx, sessionId: freshSessionId, model: this.sessionModel, err: modelError },
                'ACP icode model selection failed on retry session',
              );
              for (const msg of modelSelectionFailure(modelError)) yield msg;
              return;
            }
          } else {
            const modelConfig = sessionModel ? resolveSessionModelConfigOption(freshSession, sessionModel) : null;
            if (!nativeTool && modelConfig && sessionModel) {
              try {
                await client.setSessionConfigOption(freshSessionId, modelConfig.configId, sessionModel);
              } catch {
                /* best-effort — continue with agent default */
              }
            }
          }

          // Announce the replacement session so the invocation layer rebinds the
          // session chain to the fresh sessionId. Without this, the next resume
          // would target the dead session and hit the zero-event path again.
          yield {
            type: 'session_init',
            catId: this.catId,
            sessionId: freshSessionId,
            ephemeralSession: false,
            metadata,
            timestamp: Date.now(),
          };

          // Consumer may abort during the yield above (mirrors Window 3)
          if (options?.signal?.aborted) {
            yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
            return;
          }

          // Build effective prompt with system prompt (fresh session has no memory)
          const retryPrompt = options?.systemPrompt
            ? `${options.systemPrompt}\n\n${prompt}`
            : options?.resumeFallbackSystemPrompt
              ? `${options.resumeFallbackSystemPrompt}\n\n${prompt}`
              : prompt;

          acpState = createAcpSessionState();
          const retryState = acpState;
          let retryEventCount = 0;
          let retryHasResponseOutput = false;
          log.info({ ...ctx, sessionId: freshSessionId }, '#1091: retry promptStream on fresh session');
          promptPhase = 'active_unacknowledged';
          // The retry is a new turn on a new session: take its own append boundary.
          const retryKimiBoundary = await this.captureKimiBoundary(client, freshSessionId, cwd);
          promptStreamStartedAt = Date.now();
          for await (const event of this.promptStreamWithBusyRetry(
            client,
            freshSessionId,
            withAcpImages(retryPrompt, imageBlocks),
            promptStreamOpts,
            ctx,
            options?.signal,
            {
              ...busyRetryHooks,
              beforeAttempt: async (busyAttempt: number) => {
                const preparedRequest: PreparedProviderRequestV1 = Object.freeze({
                  v: 1,
                  boundaryReason: busyAttempt > 0 ? 'provider_busy' : 'missing_session',
                  message: Object.freeze({ body: retryPrompt }),
                  nativeInstructions: Object.freeze([]),
                  runtime: Object.freeze({
                    provider: this.providerName,
                    carrier: 'acp',
                    ...(this.modelName ? { model: this.modelName } : {}),
                    protocol: 'acp',
                  }),
                  tools: declaredUnknownToolSurface(retryConfig.mcpServers),
                  providerNativeVisibility: 'unknown' as const,
                });
                await options?.beforeProviderLaunch?.(preparedRequest);
              },
            },
          )) {
            this.observeUsageTelemetry(event);
            // Skip synthetic events (capacity/idle/tool-wait warnings)
            if (event.update?.sessionUpdate === 'provider_capacity_signal') continue;
            if (event.update?.sessionUpdate === 'stream_idle_warning') continue;
            if (event.update?.sessionUpdate === 'stream_tool_wait_warning') continue;

            retryEventCount++;
            const result = transformAcpEvent(event, this.catId, metadata, retryState);
            if (!result) continue;
            retryHasResponseOutput ||= (Array.isArray(result) ? result : [result]).some(hasAcpResponseOutput);
            if (Array.isArray(result)) {
              for (const msg of result) yield msg;
            } else {
              yield result;
            }
          }
          markPromptAcknowledged();
          log.info({ ...ctx, sessionId: freshSessionId, retryEventCount }, '#1091: retry promptStream completed');

          // Flush trailing thinking from retry
          const retryThinking = flushAcpThinking(retryState, this.catId, metadata);
          if (retryThinking) yield retryThinking;
          // The retry is its own turn; only its terminal record may explain it.
          const retryKimiOutcome = await this.kimiTurnOutcomeFor(client, freshSessionId, cwd, retryKimiBoundary);
          if (retryKimiOutcome?.kind === 'failed' && !options?.signal?.aborted)
            throw new AcpTerminalFailureError(this.providerName, retryKimiOutcome.failure, retryHasResponseOutput);
          if (!retryHasResponseOutput && !options?.signal?.aborted) throw new AcpEmptyResponseError(this.providerName);
          client.clearRecentCapacitySignal();
          deferredTerminal = { metadata, unconfirmed: promptStopUnconfirmed() };
          return; // Exit — retry path handled completion
        } catch (retryErr) {
          const isExpectedRetryUserCancel =
            isExpectedUserCancelSignal(options?.signal) &&
            !(retryErr instanceof AcpTimeoutError) &&
            !(retryErr instanceof AcpStreamIdleError) &&
            !(retryErr instanceof AcpTerminalFailureError) &&
            !(retryErr instanceof AcpEmptyResponseError);
          if (sessionId && (retryErr instanceof AcpTimeoutError || retryErr instanceof AcpStreamIdleError)) {
            sealActivePromptSession(sessionId);
          }
          if (retryErr instanceof AcpTimeoutError || retryErr instanceof AcpStreamIdleError) {
            yield* settlePendingAcpRecalls(acpState, this.catId, metadata, 'timeout');
          } else if (
            retryErr instanceof AcpSessionCancelledError ||
            retryErr instanceof AcpPromptCancelledError ||
            isExpectedRetryUserCancel
          ) {
            yield* settlePendingAcpRecalls(acpState, this.catId, metadata, 'cancelled');
          }
          if (isExpectedRetryUserCancel) {
            log.info(
              {
                ...ctx,
                errorCode: 'canceled',
                reason: options?.signal?.reason,
                phase: 'retry_prompt',
                sessionId,
              },
              'ACP invocation cancelled by user',
            );
            if (sessionId && client.hasPromptFinalResponse?.(sessionId) === true) markPromptAcknowledged();
            deferredTerminal = { metadata, unconfirmed: promptStopUnconfirmed() };
            return;
          }
          const retryErrMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          log.error({ ...ctx, sessionId, err: retryErrMsg }, '#1091: retry with fresh session also failed');
          const terminalFailure = retryErr instanceof AcpTerminalFailureError;
          const retryErrorCode = terminalFailure
            ? retryErr.hadResponseOutput
              ? 'prompt_failure'
              : 'empty_response'
            : retryErr instanceof AcpEmptyResponseError
              ? 'empty_response'
              : 'prompt_failure';
          const diagnostics = protocolErrorDiagnostics(retryErr, this.providerName);
          yield {
            type: 'error',
            catId: this.catId,
            error: terminalFailure ? retryErrMsg : `resume_empty_retry_failed: ${retryErrMsg}`,
            errorCode: retryErrorCode,
            metadata: {
              ...metadata,
              ...(diagnostics ? { cliDiagnostics: diagnostics } : {}),
            },
            timestamp: Date.now(),
          };
          // A provider error response is still the final prompt response: the turn ended, so the
          // existing recovery path must see an acknowledged prompt rather than an unknown stop.
          if (sessionId && client.hasPromptFinalResponse?.(sessionId) === true) markPromptAcknowledged();
          deferredTerminal = { metadata, unconfirmed: promptStopUnconfirmed() };
          return; // Exit — error path handled completion
        }
      }

      // Flush any remaining accumulated thinking before done.
      const trailingThinking = flushAcpThinking(acpState, this.catId, metadata);
      if (trailingThinking) yield trailingThinking;
      // The Kimi terminal was read once above; only an unproven empty turn remains.
      if (!hasResponseOutput && !options?.signal?.aborted) throw new AcpEmptyResponseError(this.providerName);
      // Successful prompt — provider has recovered; clear stale capacity signal
      client.clearRecentCapacitySignal();

      deferredTerminal = { metadata, unconfirmed: promptStopUnconfirmed() };
    } catch (err) {
      const isExpectedUserCancel =
        isExpectedUserCancelSignal(options?.signal) &&
        !(err instanceof AcpTimeoutError) &&
        !(err instanceof AcpStreamIdleError) &&
        !(err instanceof AcpTerminalFailureError) &&
        !(err instanceof AcpEmptyResponseError);
      if (this.antigravity && sessionId) sealActivePromptSession(sessionId);
      if (sessionId && (err instanceof AcpTimeoutError || err instanceof AcpStreamIdleError)) {
        sealActivePromptSession(sessionId);
      }
      if (err instanceof AcpTimeoutError || err instanceof AcpStreamIdleError) {
        yield* settlePendingAcpRecalls(acpState, this.catId, metadata, 'timeout');
      } else if (
        err instanceof AcpSessionCancelledError ||
        err instanceof AcpPromptCancelledError ||
        isExpectedUserCancel
      ) {
        yield* settlePendingAcpRecalls(acpState, this.catId, metadata, 'cancelled');
      }
      const waitedMs = promptStreamStartedAt ? Date.now() - promptStreamStartedAt : 0;
      // P1: stderr may arrive after timeout — give a grace window for late capacity signals
      if (!capacitySignal && err instanceof AcpTimeoutError) {
        await new Promise((r) => setTimeout(r, 2_000));
      }
      // F149: Zero-event stall with capacity signal — yield warning before error
      if (capacitySignal && !capacityWarningYielded) {
        capacityWarningYielded = true;
        log.info({ ...ctx }, 'ACP capacity warning yielded (catch path)');
        yield makeCapacityWarning(this.catId, this.providerName, capacitySignal, metadata);
      }
      // Flush any pending thinking accumulated before the error — don't lose user-visible content.
      const pendingThinking = flushAcpThinking(acpState, this.catId, metadata);
      if (pendingThinking) yield pendingThinking;

      const classified = classifyError(err, capacitySignal, client.recentCapacitySignal);
      const errorCode =
        !sessionSetupComplete && classified.errorCode === 'prompt_failure' ? 'init_failure' : classified.errorCode;
      const { errorMsg } = classified;
      const cancelSignal = options?.signal;
      if (isExpectedUserCancel) {
        log.info(
          {
            ...ctx,
            errorCode: 'canceled',
            reason: cancelSignal?.reason,
            phase: sessionSetupComplete ? 'prompt' : 'session_setup',
            sessionId,
            eventCount,
            waitedMs,
          },
          'ACP invocation cancelled by user',
        );
      } else {
        const diagnostics = protocolErrorDiagnostics(err, this.providerName);
        if (err instanceof AcpSessionCancelledError && options?.signal?.aborted === true) {
          log.info(
            {
              ...ctx,
              errorCode,
              err: errorMsg,
              phase: sessionSetupComplete ? 'prompt' : 'session_setup',
              sessionId,
              eventCount,
              waitedMs,
            },
            'ACP invocation cancelled',
          );
        } else {
          log.error(
            {
              ...ctx,
              errorCode,
              err: errorMsg,
              phase: sessionSetupComplete ? 'prompt' : 'session_setup',
              sessionId,
              eventCount,
              waitedMs,
            },
            'ACP invocation failure',
          );
        }
        yield {
          type: 'error',
          catId: this.catId,
          error: toUserFacingError(this.providerName, errorCode, errorMsg),
          errorCode,
          metadata: {
            ...metadata,
            ...(diagnostics ? { cliDiagnostics: diagnostics } : {}),
          },
          timestamp: Date.now(),
        };
      }
      // A provider error response is still the final prompt response, so this turn ended at the
      // protocol boundary; only a genuine transport/timeout/cancel stays unconfirmed.
      if (sessionId && client.hasPromptFinalResponse?.(sessionId) === true) markPromptAcknowledged();
      deferredTerminal = { metadata, unconfirmed: promptStopUnconfirmed() };
    } finally {
      const [dshSettlement] = await Promise.allSettled([dshTurn?.dispose()]);
      if (sessionId) cancelActivePromptSession(sessionId);
      agyActive = false;
      permissionLifetime?.abort('provider_cancelled');
      if (permissionHandler && sessionId)
        client.setSessionPermissionHandler(sessionId, (_request, respond) => respond({ cancelled: true }));
      if (this.antigravity && sessionId) client.setSessionPermissionHandler(sessionId);
      if (this.antigravity && requiresProviderShutdown()) await client.close?.();
      if (requestInputBridge) {
        // Clear the bridge first so no late request re-enters a dead turn, then
        // terminalize any interaction still waiting on the human — an orphaned
        // card must never outlive the invocation that asked the question.
        if (sessionId) client.setSessionRequestHandler(sessionId, undefined);
        const pendingPort = options?.runtimeInteractionPort;
        const pendingInvocationId = options?.auditContext?.invocationId;
        if (requestInputBridge.hasPending() && pendingPort?.invalidateInvocation && pendingInvocationId) {
          try {
            await pendingPort.invalidateInvocation(pendingInvocationId, 'provider_cancelled');
            log.warn(
              { ...ctx, sessionId, invocationId: pendingInvocationId },
              'ACP icode turn ended with a pending request_input — interaction invalidated',
            );
          } catch (err) {
            log.warn(
              { ...ctx, sessionId, err: err instanceof Error ? err.message : String(err) },
              'ACP icode failed to invalidate a pending request_input interaction',
            );
          }
        }
      }
      try {
        if (isInvocationBoundMcpLaunch(options?.callbackEnv) && sessionId) {
          try {
            await lease.closeTurn(sessionId);
          } catch (err) {
            // The pool stops admitting work to this carrier and retires it once
            // any active peers drain. Cleanup must not rewrite the turn result.
            log.warn(
              { ...ctx, sessionId, err: err instanceof Error ? err.message : String(err) },
              'ACP turn-bound session cleanup failed; carrier draining',
            );
          }
        } else if (this.protocolAdapter === 'icode' && sessionId) {
          // iCode: a persisted session rejects overlay re-injection while a live
          // instance holds it — end the instance each turn so the next turn can
          // session/load with fresh per-turn credentials. Best-effort: the
          // provider keeps the persisted conversation either way.
          try {
            await client.closeSession(sessionId);
            log.info({ ...ctx, sessionId }, 'ACP icode session instance closed (per-turn session/close)');
          } catch (err) {
            log.warn(
              { ...ctx, sessionId, err: err instanceof Error ? err.message : String(err) },
              'ACP icode best-effort session/close failed',
            );
          }
        }
      } finally {
        client.offCapacity(onCapacity);
        if (onAbort && options?.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
        let releaseError: unknown;
        let releaseStoppedCarrier = false;
        try {
          releaseStoppedCarrier = await lease.release();
        } catch (err) {
          // Keep the original completed response available for normal terminal delivery. A pool-key
          // retirement failure can also belong to a different carrier, so pin the proof to our lease.
          const ownTimeout =
            err instanceof AcpChildExitTimeout &&
            lease.client instanceof AcpClient &&
            lease.client.ownsShutdownTimeout(err)
              ? err
              : undefined;
          if (deferredTerminal && !deferredTerminal.unconfirmed && ownTimeout) {
            log.info(
              { ...ctx, sessionId, childPid: ownTimeout.childPid },
              'Waiting for the completed ACP turn carrier to exit',
            );
            try {
              await ownTimeout.waitForExit(options?.signal);
              releaseStoppedCarrier = !options?.signal?.aborted && lease.client.hasExited === true;
            } catch (lateError) {
              releaseError = lateError;
            }
          }
          if (!releaseStoppedCarrier) {
            // Only a native child-exit observation has the provenance required by the durable receipt.
            if (ownTimeout?.nativeExit)
              options?.onAcpCarrierLateExit?.(
                ownTimeout.nativeExit.then((event) => ({ v: 1, kind: 'acp_child_exit', leaseId, ...event })),
              );
            releaseError ??= err;
          }
        }
        // A release that kept the shared process alive is not stop proof. Only a real exit or a
        // release whose controlled close completed is: a transport error sets isAlive false without
        // any native exit, so availability and closed/killed never stand in for stop evidence.
        const carrierStopped = releaseStoppedCarrier || lease.client.hasExited === true;
        if (releaseError) {
          log.warn(
            { ...ctx, sessionId, err: releaseError instanceof Error ? releaseError.message : String(releaseError) },
            'ACP lease release did not confirm the carrier stop; keeping the turn stop unknown',
          );
          if (deferredTerminal) {
            // Mark the stop unknown before the failure propagates. invoke-single-cat stops on this
            // flag; the bridge instead receives the rejected return and emits session_contract_failed.
            yield {
              type: 'status',
              catId: this.catId,
              providerTeardown: 'unconfirmed' as const,
              content: '停止尚未确认，执行绑定仍被占用',
              timestamp: Date.now(),
            };
          }
          throw releaseError;
        }
        if (dshSettlement.status === 'rejected') throw dshSettlement.reason;
        if (deferredTerminal) {
          yield {
            type: 'done',
            catId: this.catId,
            metadata: deferredTerminal.metadata,
            ...(deferredTerminal.unconfirmed && !carrierStopped ? { providerTeardown: 'unconfirmed' as const } : {}),
            timestamp: Date.now(),
          };
        }
      }
    }
  }
}

/** @deprecated Use AcpAgentService. Alias for backward compatibility during transition. */
export const GeminiAcpAdapter = AcpAgentService;
/** @deprecated Use AcpAgentServiceConfig. */
export type { AcpAgentServiceConfig as GeminiAcpAdapterConfig_Deprecated };

function resolveSessionModelConfigOption(
  session: { configOptions?: unknown },
  modelId: string,
): { configId: string } | null {
  const configOptions = session.configOptions;
  if (!Array.isArray(configOptions)) return null;
  const modelOption = configOptions.find(
    (option) => isRecord(option) && (option.id === 'model' || option.category === 'model'),
  );
  if (!isRecord(modelOption)) return null;
  const configId = typeof modelOption.id === 'string' ? modelOption.id.trim() : '';
  if (!configId) return null;
  if (modelOption.currentValue === modelId) return null;
  const optionValues = Array.isArray(modelOption.options)
    ? modelOption.options
        .map((option) => (isRecord(option) && typeof option.value === 'string' ? option.value.trim() : ''))
        .filter(Boolean)
    : [];
  if (optionValues.length > 0 && !optionValues.includes(modelId)) return null;
  return { configId };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** F149: Build a provider_signal warning for realtime capacity display. */
function makeCapacityWarning(
  catId: CatId,
  providerName: string,
  signal: AcpCapacitySignal,
  metadata: MessageMetadata,
): AgentMessage {
  return {
    type: 'provider_signal',
    catId,
    content: JSON.stringify({
      type: 'warning',
      presentation: 'transient_status',
      message: `${providerName} 服务端容量不足，正在重试 (${signal.message.slice(0, 100)})`,
    }),
    metadata,
    timestamp: Date.now(),
  };
}

/** Max age (ms) for client-level capacity signal to be used as fallback evidence. */
const RECENT_SIGNAL_MAX_AGE_MS = 10 * 60 * 1000;

/** Control/usage events prove transport activity, not that the agent answered. */
function hasAcpResponseOutput(message: AgentMessage): boolean {
  return (
    (message.type === 'text' && Boolean(message.content?.trim())) ||
    message.type === 'tool_use' ||
    message.type === 'tool_result'
  );
}

/** Some providers resolve failed turns as end_turn without forwarding a cause. */
class AcpPromptCancelledError extends Error {
  constructor() {
    super('ACP prompt stopped: cancelled');
  }
}

class AcpEmptyResponseError extends Error {
  constructor(providerName: string) {
    super(
      `${providerName} 未返回可用回复或工具调用，无法确认本轮成功。` +
        '上游未提供失败原因；请检查该成员的额度、登录状态及执行记录后重试。',
    );
    this.name = 'AcpEmptyResponseError';
  }
}

/**
 * ACP settled the prompt as a clean `end_turn`, but the provider's own turn
 * ledger proves this turn failed. Kimi's bridge only forwards auth errors over
 * JSON-RPC, so this typed error carries the bounded cause instead.
 */
class AcpTerminalFailureError extends Error {
  constructor(
    providerName: string,
    readonly failure: KimiTurnFailure,
    readonly hadResponseOutput: boolean,
  ) {
    super(
      hadResponseOutput
        ? `${providerName} 本轮在失败前已输出部分内容，但上游终态为失败。上游报告：${formatKimiTurnFailure(failure)}`
        : `${providerName} 未返回可用回复或工具调用，无法确认本轮成功。上游报告：${formatKimiTurnFailure(failure)}`,
    );
    this.name = 'AcpTerminalFailureError';
  }
}

type SpawnContextCarrier = {
  readonly spawnContext?: { readonly cwd: string; readonly env: Readonly<Record<string, string | undefined>> };
};

/** Pattern for stream idle stall errors thrown by AcpClient idle watchdog. */
const STREAM_IDLE_RE = /Stream idle|STREAM_IDLE_STALL/i;

/** Supplemental diagnostics are display-only; never feed them into cause classification. */
function protocolErrorDiagnostics(err: unknown, providerName: string): MessageMetadata['cliDiagnostics'] {
  const protocolError = err instanceof AcpSessionBindingError ? err.cause : err;
  if (
    !(protocolError instanceof AcpProtocolError) ||
    typeof protocolError.data !== 'object' ||
    protocolError.data === null
  )
    return undefined;
  const diagnostics = (protocolError.data as Record<string, unknown>).diagnostics;
  return typeof diagnostics === 'string' && diagnostics.trim()
    ? buildCliDiagnosticContext({ rawText: diagnostics, debugRef: { command: providerName, signal: null } })
    : undefined;
}

function classifyError(
  err: unknown,
  capacitySignal: AcpCapacitySignal | null | undefined,
  clientRecentSignal?: AcpCapacitySignal | null,
): { errorCode: string; errorMsg: string } {
  if (err instanceof AcpSessionCancelledError) {
    return { errorCode: 'canceled', errorMsg: err.message };
  }
  if (err instanceof AcpEmptyResponseError) return { errorCode: 'empty_response', errorMsg: err.message };
  if (err instanceof AcpTerminalFailureError)
    return {
      errorCode: err.hadResponseOutput ? 'prompt_failure' : 'empty_response',
      errorMsg: err.message,
    };
  if (err instanceof AcpImageInputError) return { errorCode: err.code, errorMsg: err.message };
  if (err instanceof AcpProtocolError) {
    // JSON-RPC data.error carries the real cause (e.g. Kimi wraps exceptions
    // as -32603 "Internal error" with the detail in data). Surface it.
    const dataDetail =
      typeof err.data === 'object' && err.data !== null && 'error' in (err.data as Record<string, unknown>)
        ? String((err.data as Record<string, unknown>).error)
        : null;
    const fullMsg = dataDetail ? `${err.message} — ${dataDetail}` : err.message;

    if (isAgentBusyError(err)) {
      // turn.agent_busy after busy-retry exhaustion — agent-internal turn still active
      return { errorCode: 'agent_busy', errorMsg: fullMsg };
    }
    // Issue #1798: check the credential signal BEFORE the capacity/mcp heuristics.
    // A route named e.g. "mcp-gateway" or "capacity-prod" would otherwise be
    // swallowed by those substring tests and never reach the credential branch.
    const missingCredential = extractMissingCredential(fullMsg);
    if (missingCredential) {
      return { errorCode: 'credential_missing', errorMsg: fullMsg };
    }
    if (err.code === -32000 || fullMsg.includes('capacity')) {
      return { errorCode: 'model_capacity', errorMsg: fullMsg };
    }
    if (/\bmcp\b/i.test(fullMsg)) {
      return { errorCode: 'mcp_pollution', errorMsg: fullMsg };
    }
    return { errorCode: 'prompt_failure', errorMsg: fullMsg };
  }
  if (err instanceof AcpTimeoutError) {
    // Priority 1: invoke-level listener captured signal in real time
    if (capacitySignal) {
      return {
        errorCode: 'model_capacity',
        errorMsg: `Provider capacity exhausted (upstream 429, evidence: invoke_signal). ${capacitySignal.message}`,
      };
    }
    // Priority 2: client-level signal within window — delayed stderr from CLI buffering
    if (clientRecentSignal && Date.now() - clientRecentSignal.timestamp < RECENT_SIGNAL_MAX_AGE_MS) {
      const ageS = Math.round((Date.now() - clientRecentSignal.timestamp) / 1000);
      return {
        errorCode: 'model_capacity',
        errorMsg: `Provider capacity exhausted (upstream 429, evidence: recent_process_signal, ${ageS}s ago). ${clientRecentSignal.message}`,
      };
    }
    return { errorCode: 'turn_budget_exceeded', errorMsg: err.message };
  }
  // F149: Stream idle stall — provider started responding then went silent
  const msg = err instanceof Error ? err.message : String(err);
  if (STREAM_IDLE_RE.test(msg) || (err instanceof Error && (err as { code?: string }).code === 'STREAM_IDLE_STALL')) {
    return { errorCode: 'stream_idle_stall', errorMsg: msg };
  }
  if (msg.includes('ENOENT') || msg.includes('spawn')) {
    return { errorCode: 'init_failure', errorMsg: msg };
  }
  return { errorCode: 'prompt_failure', errorMsg: msg };
}

/** Map internal error codes to user-friendly messages that clarify the failure source.
 *  Format: `{errorCode}: {errorMsg}\n{user-facing explanation}`
 *  The errorCode prefix is preserved for machine grep-ability (tests + invoke-helpers). */
function toUserFacingError(providerName: string, errorCode: string, errorMsg: string): string {
  const label = providerName === 'acp' ? 'ACP agent' : providerName;
  const base = `${errorCode}: ${errorMsg}`;
  switch (errorCode) {
    case 'agent_busy':
      return `${base}\n! ${label} 正在处理内部轮次（如后台任务完成通知），自动重试后仍被占用。非 ${deploymentDefaults.brand.displayName} 系统故障，稍后重试即可。`;
    case 'model_capacity':
      return `${base}\n! ${label} 服务端容量不足（服务器繁忙），非 ${deploymentDefaults.brand.displayName} 系统故障。`;
    case 'stream_idle_stall':
      return `${base}\n! ${label} 服务端响应中断（服务器可能繁忙或不稳定），非 ${deploymentDefaults.brand.displayName} 系统故障。`;
    case 'turn_budget_exceeded': {
      // #1186: Derive actual timeout from error message instead of hardcoding 15m.
      // AcpTimeoutError format: "...did not respond within ${ms}ms"
      const budgetMatch = errorMsg.match(/within (\d+)ms/);
      const budgetMinutes = budgetMatch ? Math.round(Number(budgetMatch[1]) / 60_000) : '?';
      return `${base}\n! 本轮对话时间预算用完（${budgetMinutes}分钟），agent 可能在执行复杂工具链。非故障，可重试。`;
    }
    case 'mcp_pollution':
      return `${base}\n! ${label} 工具调用异常（MCP 服务端错误）。`;
    case 'credential_missing': {
      // Issue #1798: DSH resolved the route but could not find the referenced
      // credential. Say which route and which *name* is missing, and point at the
      // native config — without ever suggesting that swapping in another key name
      // is a supported fix (that is a deliberate user decision, not a product behavior).
      //
      // Only the bounded route/reference are echoed, and those passed through the
      // repository sanitizer. The raw envelope stays in the structured log;
      // `errorCode` carries only the classification, never the raw payload.
      const found = extractMissingCredential(errorMsg);
      const route = found?.route ? `「${found.route}」` : '';
      const ref = found?.reference ? `「${found.reference}」` : '';
      return (
        `credential_missing: DSH 未能解析当前路由所需的凭据引用。\n` +
        `! ${label} 当前选定路由${route}缺少凭据：原生配置声明的引用名称${ref}，` +
        '在原生凭据服务与启动环境中都未能解析到值。\n' +
        '这是凭据的**引用名称**，不是密钥正文——密钥本身可能保存在别处。\n' +
        '排查顺序：确认实际 launcher 与其设置的 DSH_HOME → 检查该 profile 及其后续 overlay 中的 provider 与 apiKeyEnv → ' +
        '在 DSH 原生配置中登记该引用名，或按你确认的账户显式修正路由引用。\n' +
        '系统不会自动改用其他密钥，也不会替你修改原生配置。'
      );
    }
    case 'init_failure':
      return `${base}\n! ACP agent 启动失败（本地进程异常）。`;
    case 'prompt_failure':
      if (/Premature close|ECONNRESET|socket hang up/i.test(errorMsg)) {
        return `${base}\n! ${label} 与服务端连接中断（Premature close），非 ${deploymentDefaults.brand.displayName} 系统故障。`;
      }
      return base;
    default:
      return base;
  }
}
