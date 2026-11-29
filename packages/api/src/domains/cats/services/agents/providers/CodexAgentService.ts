import type { RuntimeProviderProfile } from '../../../../../config/account-resolver.js';
import { findCodexProjectMcpConflict } from '../../../../../config/capabilities/codex-project-mcp-compatibility.js';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { finalizeCodexAccountEnvironment } from '../../../../../config/codex-account-environment.js';
import {
  CODEX_API_DEFAULT_BASE_URL,
  codexApiSharesConversationState,
  resolveCodexAccountLaunch,
  resolveCodexApiExecutionHome,
} from '../../../../../config/codex-account-launch.js';
import { codexCliConfig } from '../../../../../config/codex-launch-config.js';
import { codexManagedLaunchArgs } from '../../../../../config/codex-managed-launch.js';
import { prepareCodexApiSharedConversationState } from '../../../../../config/codex-managed-layout.js';
import { assertCodexManagedPlatformSupport } from '../../../../../config/codex-managed-support.js';
import {
  assertCodexSharedStateRoots,
  codexUsesSharedState,
  resolveCodexSharedStateRoots,
} from '../../../../../config/codex-shared-state.js';
import { prepareCodexEnvironment } from '../../../../../utils/codex-network-environment.js';
import { MODEL_ENDPOINT_ENV } from '../invocation/egress/process-markers.js';
import { toolExecutionPolicyAllowedToolNames } from '../invocation/tool-execution-policy.js';
import { agentServiceGeneration } from '../registry/AgentRegistry.js';
import { inspectCodexImportSession, listCodexImportSessions } from './CodexLocalSessionSource.js';
import {
  CODEX_ACTIVE_WORK_CONTEXT_DECISION,
  CODEX_COMPACTION_CONTINUATION_TRIGGER,
  codexActiveWorkContext,
} from './codex-active-work-context.js';
import { bindCodexAccountConfiguration } from './codex-app-server-account-configuration.js';
import {
  codexConfigObjectFromArgs,
  codexDeclaredServerNames,
  codexMcpConfigArgs,
  codexNativeMcpThreadConfig,
  isCodexConfigObject,
  mergeCodexConfig,
  withoutCodexMcpAssignments,
} from './codex-config-overrides.js';
import { withCodexContextInput } from './codex-context-input.js';
import { CODEX_DESKTOP_ISOLATION_ARGS, CODEX_RESTRICTED_APPS_ARGS } from './codex-desktop-isolation.js';
import { type CodexMcpInputPlan, captureCodexMcpInput } from './codex-mcp-input.js';
import { codexWatcherPolicyArgs } from './codex-watcher-policy.js';
import { watcherMcpInput } from './watcher-mcp-input.js';

export { codexConfigObjectFromArgs } from './codex-config-overrides.js';

import { buildCodexModelCatalogArgs, isCodexCustomCatalogModel } from './codex-model-catalog.js';
import { extractUserEnvTemplates, hasSupportedEnvTemplate, resolveEnvMap } from './env-map.js';
/**
 * Codex Agent Service
 * 使用 Codex CLI 子进程调用缅因猫 (Codex)
 *
 * CLI 调用方式:
 *   codex exec --json --sandbox danger-full-access --add-dir .git --config approval_policy="on-request" "prompt"
 *   codex exec resume SESSION_ID --json --config sandbox_mode="danger-full-access" --config approval_policy="on-request" "prompt"
 *
 * NDJSON 事件格式:
 *   thread.started  → session_init (含 thread_id)
 *   item.started (command_execution) → tool_use
 *   item.completed (agent_message) → text
 *   item.completed (command_execution) → tool_result
 *   item.completed (file_change) → tool_use
 *   turn.started / 其余 item 事件 → 跳过
 *   successful stream end after turn.completed → exactly one runtime-canonical final signature
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CatId,
  catRegistry,
  createCatId,
  resolveCliEffortOverride,
  resolveCodexSpeed,
  resolveCodexSpeedWire,
} from '@cat-cafe/shared';
import {
  MCP_CALLBACK_ENV_KEYS,
  MCP_SESSION_ENV_KEYS,
  resolveCatCafeNodeCommand,
} from '../../../../../config/capabilities/mcp-constants.js';
import { bindPluginMcpEnvironment } from '../../../../../config/capabilities/plugin-mcp-environment.js';
import { deriveAutoCompactTokenLimit, getCatEffort } from '../../../../../config/cat-config-loader.js';
import { getCatModel } from '../../../../../config/cat-models.js';
import { type CodexCarrierMode, captureCodexLaunchPolicy } from '../../../../../config/codex-cli.js';
import {
  createCodexPassiveQuotaTurnTracker,
  observeCodexSessionQuota,
  prepareCodexPassiveQuotaContext,
} from '../../../../../config/codex-session-quota.js';
import { estimateCostFromTokens } from '../../../../../config/model-pricing.js';
import { createModuleLogger } from '../../../../../infrastructure/logger.js';
import { buildCliNotFoundDiagnostic } from '../../../../../utils/cli-diagnostics.js';
import { formatCliExitError } from '../../../../../utils/cli-format.js';
import { CLI_EXECUTION_ID_ENV, CLI_EXECUTION_OWNER_BINDING_ENV } from '../../../../../utils/cli-process-ownership.js';
import {
  formatCliNotFoundError,
  formatCustomCliNotFoundError,
  isKnownCliCommand,
  resolveCliCommand,
} from '../../../../../utils/cli-resolve.js';
import {
  buildChildEnv,
  isCliError,
  isCliTimeout,
  isLivenessWarning,
  KILL_GRACE_MS,
  spawnCli,
  withVerdictGhGuardEnv,
} from '../../../../../utils/cli-spawn.js';
import type { SpawnFn } from '../../../../../utils/cli-types.js';
import { findMonorepoRoot } from '../../../../../utils/monorepo-root.js';
import { sanitizeCliStderr } from '../../../../../utils/sanitize-cli-stderr.js';
import { AuditEventTypes, getEventAuditLog } from '../../orchestration/EventAuditLog.js';
import { CodexActiveWriterRecoveryError } from '../../runtime-session/CodexSessionReplacementProvenance.js';
import { CliRawArchive } from '../../session/CliRawArchive.js';
import type {
  AgentCarrierSession,
  AgentCarrierSessionOptions,
  AgentContextBinding,
  AgentContextCapacity,
  AgentFreshnessCarrierCapability,
  AgentMessage,
  AgentService,
  AgentServiceOptions,
  LocalSessionReadInput,
  MessageMetadata,
  PreparedProviderRequestV1,
  ProviderCompactionObservation,
  ProviderContinuityPreflight,
  ProviderNativeCapabilitySource,
  ProviderNativeGoal,
  ProviderNativeGoalRequest,
  ProviderNativeRealtimeConsumer,
  ProviderNativeRealtimeEvent,
  ProviderNativeRealtimeSession,
  ProviderNativeReview,
  ProviderNativeReviewRequest,
  ProviderNativeStatus,
  ProviderNativeThreadFork,
  TokenUsage,
  ToolExecutionPolicy,
} from '../../types.js';
import { appendProviderSubexecutionEvent } from '../../types.js';
import type { AuditLogSink, RawArchiveSink } from '../providers/codex-audit-hooks.js';
import { extractCommandExecutionLifecycle, sanitizeRawEvent } from '../providers/codex-audit-hooks.js';
import {
  type CodexStreamState,
  finalizeCodexStream,
  parseCodexReconnectNotice,
  transformCodexEvent,
} from '../providers/codex-event-transform.js';
import { scanAndPublishCodexImages } from '../providers/codex-image-scanner.js';
import { type CodexNativeImageSource, codexImageOriginEnvelope } from '../providers/codex-native-image-origin.js';
import {
  type CodexSessionContextSnapshotResolver,
  createCodexSessionContextSnapshotResolver,
  measureCodexSessionRolloutSize,
} from '../providers/codex-session-context-snapshot.js';
import { extractTrustedImagePaths } from '../providers/image-paths.js';
import { collectCodexCapabilitySource } from './CodexAppServerCapabilitySource.js';
import type {
  CodexAppServerLifecycleEvent,
  CodexAppServerLifecycleSnapshot,
  CodexAppServerPromptSource,
} from './CodexAppServerClient.js';
import { requestCodexAppServerGoal } from './CodexAppServerGoalControl.js';
import type { CodexAppServerHostPool } from './CodexAppServerHostPool.js';
import { recordCodexAppServerLifecycle } from './CodexAppServerLifecycleRegistry.js';
import { type CodexAppServerNativeRpcClient, runCodexAppServerInitializedRpc } from './CodexAppServerNativeRpc.js';
import { openCodexAppServerRealtimeCompanion } from './CodexAppServerRealtimeCompanionControl.js';
import { requestCodexAppServerReview } from './CodexAppServerReviewControl.js';
import {
  type CodexAppServerRecoveryBlockedEvent,
  type CodexAppServerRecoveryEvent,
  runCodexAppServerWithRecovery,
} from './CodexAppServerRunner.js';
import { requestCodexAppServerCompaction } from './CodexAppServerSessionControl.js';
import { requestCodexAppServerFork, requestCodexAppServerStatus } from './CodexAppServerStatusControl.js';
import { codexUsagePartialFields } from './CodexAppServerWatcherUsage.js';
import { CodexLiveStartupCancelledError } from './CodexLiveRunPort.js';
import { LIVE_CONTEXT_TRIGGER } from './CodexLiveTurnInput.js';
import { buildCodexNativeEffectGuardArgs } from './CodexNativeEffectGuard.js';
import { verifyReviewedNativeShellCli } from './CodexNativeShellArtifact.js';
import {
  buildCodexRealtimeFeatureArgs,
  isReservedRealtimeConfigKey,
  isReservedRealtimeFeature,
} from './CodexRealtimeFeatureConfig.js';
import {
  CodexRequiredToolsUnavailableError,
  normalizeRequiredTools,
  REQUIRED_TOOLS_UNAVAILABLE,
} from './CodexRequiredToolsPreflight.js';
import {
  appendCatCafeGithubWriteRouting,
  CODEX_APPS_WRITE_APPROVAL_ARGS,
  type CodexApprovalSurface,
  isReservedCodexAppApprovalConfigKey,
} from './codex-app-approval-routing.js';
import {
  bindCodexAppServerControlOptions,
  resolveCodexAppServerControlOptions,
} from './codex-app-server-control-options.js';
import { buildCodexCapacityRecoveryCardMessage } from './codex-capacity-recovery-card.js';
import { CodexErrorEvidence } from './codex-error-evidence.js';
import { CODEX_LIVE_POLICY_ARGS } from './codex-live-policy.js';
import { codexLoopbackProxyEnvironment } from './codex-loopback-proxy-env.js';
import { type PreparedCodexNativeLaunch, prepareCodexNativeLaunch } from './codex-plugin-native-launch.js';
import {
  buildCodexServedModelMismatchEvent,
  codexHostServedModels,
  createCodexServedModelTracker,
  mergeRustLogDirective,
  snapshotFromHostEntry,
} from './codex-served-model.js';
import { createDirectAgentCarrierSession } from './DirectAgentCarrierSession.js';
import { compileL0ViaSubprocess } from './l0-compiler.js';
import {
  createMcpSchemaDeliveryLaunchConfig,
  resolveMcpSchemaDeliveryDiscoverySurface,
  resolveMcpSchemaDeliveryForProviderLaunch,
} from './mcp-schema-delivery-capability.js';
import {
  bindSessionCredentialFile,
  isInvocationBoundMcpLaunch,
  type PreparedCredentialEnv,
  resolveSessionCredentialFile,
  writeSessionCredentialFile,
} from './session-credential-file.js';

const log = createModuleLogger('codex-agent');

interface CodexProviderRecoveryTracker {
  attempts: string[];
  lastAttempt?: number;
}

const ACTIVE_WRITER_WAIT_NOTICE_MS = 10_000;

export function buildCodexActiveWriterWaitSignal(input: {
  catId: CatId;
  metadata: MessageMetadata;
  event: CodexAppServerRecoveryEvent;
  timestamp?: number;
}): AgentMessage | null {
  if (input.event.reason !== 'active_writer_retry' || (input.event.elapsedMs ?? 0) < ACTIVE_WRITER_WAIT_NOTICE_MS) {
    return null;
  }
  return {
    type: 'provider_signal',
    catId: input.catId,
    content: JSON.stringify({
      type: 'warning',
      presentation: 'transient_status',
      message: '正在等待该成员的原生会话释放，可点 Stop 取消',
    }),
    metadata: {
      ...input.metadata,
      diagnostics: { appServerRecovery: input.event },
    },
    timestamp: input.timestamp ?? Date.now(),
  };
}

function codexEventType(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const type = (event as Record<string, unknown>).type;
  return typeof type === 'string' ? type : undefined;
}

function isCodexProviderRecoveryEvidence(event: unknown): boolean {
  const type = codexEventType(event);
  return (
    type === 'turn.started' ||
    type === 'item.started' ||
    type === 'item.updated' ||
    type === 'item.completed' ||
    type === 'turn.completed'
  );
}

function buildCodexProviderRecoveryTransition(
  catId: CatId,
  invocationId: string | undefined,
  phase: 'reconnecting' | 'recovered' | 'failed',
  tracker: CodexProviderRecoveryTracker,
  evidence?: string,
): AgentMessage {
  return {
    type: 'system_info',
    catId,
    content: JSON.stringify({
      type: 'provider_recovery',
      provider: 'codex',
      phase,
      ...(invocationId ? { invocationId } : {}),
      ...(tracker.lastAttempt !== undefined ? { attempt: tracker.lastAttempt } : {}),
      attempts: tracker.attempts,
      ...(evidence ? { evidence } : {}),
    }),
    timestamp: Date.now(),
  };
}

function isCodexAppServerLifecycleEvent(value: unknown): value is CodexAppServerLifecycleEvent {
  if (typeof value !== 'object' || value === null) return false;
  return (value as { type?: unknown }).type === 'app_server.lifecycle';
}

function isCodexAppServerContextCompactionEvent(
  value: unknown,
): value is import('./CodexAppServerClient.js').CodexAppServerContextCompactionEvent {
  if (!value || typeof value !== 'object') return false;
  return (value as { type?: unknown }).type === 'app_server.context_compaction';
}

function isCodexAppServerRecoveryEvent(value: unknown): value is CodexAppServerRecoveryEvent {
  if (typeof value !== 'object' || value === null) return false;
  return (value as { type?: unknown }).type === 'app_server.recovery';
}

function isCodexAppServerRecoveryBlockedEvent(value: unknown): value is CodexAppServerRecoveryBlockedEvent {
  if (typeof value !== 'object' || value === null) return false;
  return (value as { type?: unknown }).type === 'app_server.recovery_blocked';
}

function isCodexThreadStartedEvent(value: unknown): value is { type: 'thread.started'; thread_id: string } {
  if (!value || typeof value !== 'object') return false;
  const event = value as { type?: unknown; thread_id?: unknown };
  return event.type === 'thread.started' && typeof event.thread_id === 'string';
}

function withoutFrozenInvocationCredentials(
  env: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (!env) return undefined;
  const safe = { ...env };
  delete safe[CLI_EXECUTION_ID_ENV];
  delete safe[CLI_EXECUTION_OWNER_BINDING_ENV];
  delete safe.CAT_CAFE_INVOCATION_ID;
  delete safe.CAT_CAFE_CALLBACK_TOKEN;
  return safe;
}

function withoutSessionScopedHostEnv(env: Record<string, string | null>): Record<string, string | null> {
  const safe = { ...env };
  for (const key of [...MCP_CALLBACK_ENV_KEYS, ...MCP_SESSION_ENV_KEYS]) delete safe[key];
  delete safe[CLI_EXECUTION_ID_ENV];
  delete safe[CLI_EXECUTION_OWNER_BINDING_ENV];
  return safe;
}

function removeCredentialFileFromMcpConfig(config: Record<string, unknown>): void {
  visitMcpConfigEnvironments(config, (env) => delete env.CAT_CAFE_CREDENTIAL_FILE);
}

function replaceCredentialFileInMcpConfig(config: Record<string, unknown>, path: string): void {
  visitMcpConfigEnvironments(config, (env) => {
    if (typeof env.CAT_CAFE_CREDENTIAL_FILE === 'string') env.CAT_CAFE_CREDENTIAL_FILE = path;
  });
}

function visitMcpConfigEnvironments(
  config: Record<string, unknown>,
  visit: (env: Record<string, unknown>) => void,
): void {
  const servers = config.mcp_servers;
  if (!isCodexConfigObject(servers)) return;
  for (const server of Object.values(servers)) {
    if (!isCodexConfigObject(server)) continue;
    if (!isCodexConfigObject(server.env)) continue;
    visit(server.env);
  }
}

async function waitForAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw signalReason(signal);
  let rejectAbort!: (error: Error) => void;
  const aborted = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  const onAbort = (): void => rejectAbort(signalReason(signal));
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function signalReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error(typeof signal.reason === 'string' ? signal.reason : 'native_operation_aborted');
}

function resolvePooledCredentialForLease(args: {
  current: PreparedCredentialEnv | null;
  sessionId?: string;
  reusedSessionHost?: boolean;
  namespace: string;
  callbackEnv?: Record<string, string>;
  config: Record<string, unknown>;
}): PreparedCredentialEnv | null {
  if (!args.current || !args.sessionId || args.reusedSessionHost !== false) return args.current;
  const replacement = resolveSessionCredentialFile(args.namespace, args.callbackEnv);
  if (replacement) replaceCredentialFileInMcpConfig(args.config, replacement.path);
  return replacement;
}

const APP_SERVER_LIFECYCLE_STATUS = {
  child_spawned: 'thinking',
  initialized: 'thinking',
  thread_ready: 'thinking',
  turn_accepted: 'streaming',
  active: 'streaming',
  completed: 'done',
  interrupted: 'done',
  failed: 'done',
  closing: 'done',
  closed: 'done',
} as const satisfies Record<CodexAppServerLifecycleSnapshot['stage'], 'thinking' | 'streaming' | 'done'>;

/** Redact a custom base URL for diagnostic logging — expose protocol+host only. */
function redactUrlForLog(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '[invalid-url]';
  }
}

function confirmationUnavailableError(): Error & { reasonCode: 'confirmation_unavailable' } {
  return Object.assign(new Error('Runtime interaction confirmation is unavailable'), {
    reasonCode: 'confirmation_unavailable' as const,
  });
}

export function resolveCodexApiKeyIsolationRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const userHome = env.HOME || env.USERPROFILE || homedir();
  if (platform === 'win32') {
    return join(env.LOCALAPPDATA || join(userHome, 'AppData', 'Local'), 'clowder-ai', 'codex-api-key-homes');
  }
  if (platform === 'darwin') {
    return join(userHome, 'Library', 'Caches', 'clowder-ai', 'codex-api-key-homes');
  }
  return join(env.XDG_CACHE_HOME || join(userHome, '.cache'), 'clowder-ai', 'codex-api-key-homes');
}

/**
 * Options for constructing CodexAgentService (dependency injection)
 * F32-b: catId and model are constructor parameters
 */
interface CodexAgentServiceOptions {
  /** F32-b: catId for this instance (default: 'codex') */
  catId?: CatId;
  /** F32-b: model override (default: resolved via getCatModel) */
  model?: string;
  /** Inject a custom spawn function (for testing) */
  spawnFn?: SpawnFn;
  /** Test seam — replaces the real L0 compiler subprocess (Task 3a). */
  l0CompilerFn?: typeof compileL0ViaSubprocess;
  /** Inject audit log sink (for testing) */
  auditLog?: AuditLogSink;
  /** Inject raw archive sink (for testing) */
  rawArchive?: RawArchiveSink;
  /** Inject session context resolver (for testing) */
  contextSnapshotResolver?: CodexSessionContextSnapshotResolver;
  /** Override executable name/path for Codex-family CLIs. */
  cliCommand?: string;
  /** Isolated reviewed-artifact opt-in. Stock launcher remains on its existing guard. */
  nativeShellSafetyCheck?: boolean;
  /** F254 D2 test/config seam. Default remains exec_json. */
  carrierMode?: CodexCarrierMode;
  /** Whether this host can synchronously present Codex App confirmations. */
  approvalSurface?: CodexApprovalSurface;
  /** Warm app-server host pool. Omitted keeps the per-invocation carrier. */
  appServerHostPool?: CodexAppServerHostPool;
  /** Clock/budget seam for isolated protocol fixtures; no public config or account override. */
  appServerStartupRecovery?: import('./codex-startup-recovery.js').CodexStartupRecoveryOptions;
  /** Server-owned Alpha admission for Codex Realtime conversation support. */
  nativeRealtimeCompanionEnabled?: boolean;
}

type CodexAuthMode = 'oauth' | 'api_key' | 'auto';

function getCodexAuthMode(callbackEnv?: Record<string, string>): CodexAuthMode {
  const raw = callbackEnv?.CODEX_AUTH_MODE?.trim().toLowerCase();
  if (raw === 'api_key' || raw === 'auto' || raw === 'oauth') return raw;
  return 'oauth';
}

function applyAuthMode(env: Record<string, string>, authMode: CodexAuthMode): Record<string, string | null> {
  if (authMode !== 'oauth') return env;

  // OAuth-first default: explicitly delete key-based credentials from child env.
  // spawnCli interprets `null` as "remove this key from inherited process.env".
  return {
    ...env,
    OPENAI_API_KEY: null,
    OPENAI_BASE_URL: null,
    OPENAI_API_BASE: null,
    OPENAI_ORG_ID: null,
    OPENAI_ORGANIZATION: null,
  };
}

const MAX_RECENT_STREAM_ERRORS = 5;
const MAX_STREAM_ERROR_LENGTH = 240;

function collectCodexStreamError(event: unknown, recentErrors: string[]): void {
  if (typeof event !== 'object' || event === null) return;
  const record = event as Record<string, unknown>;
  if (record.type !== 'error') return;
  const raw = record.message;
  if (typeof raw !== 'string') return;

  const msg = sanitizeCliStderr(raw.trim()).slice(0, MAX_STREAM_ERROR_LENGTH);
  if (!msg) return;

  const last = recentErrors[recentErrors.length - 1];
  if (last === msg) return;

  recentErrors.push(msg);
  if (recentErrors.length > MAX_RECENT_STREAM_ERRORS) {
    recentErrors.shift();
  }
}

function withRecentDiagnostics(base: string, recentErrors: string[]): string {
  if (recentErrors.length === 0) return base;
  const lines = recentErrors.map((line) => `- ${line}`);
  return `${base}\n最近流错误:\n${lines.join('\n')}`;
}

// F212 Phase H (Sol runtime forensics 2026-07-09 → Sol Final确权 2026-07-10):
// a provider-side exit-1 suppress helper + item-tracking boolean + suppress branch
// used to live here. Sol's R3 push back forced deletion — cli-spawn / tmux-agent-
// spawner now decide via a unified `finalSemanticDone` predicate:
//   finalSemanticDone := localFinalTerminal === 'completed'
//                     || (localFinalTerminal === null && semanticDone)
// This closes the 2×2 truth table: turn.completed only → SUPPRESS; multi-turn
// completed→failed → SURFACE; signal-only-abort (no terminal event) → SUPPRESS
// (Group A contract); nothing → SURFACE. `turn.completed` alone does NOT prove
// the invocation succeeded — the chronologically-LAST terminal event decides.
// Archive witnesses: 97449e4b (cyber-safety), 7c3fd591 / 2ffa505f / 261c3754 /
// 39f2bc4d (5 substantive completions each with turn.failed, misclassified as
// silent success under the deleted branch).
//
// The deleted identifiers are enumerated in `scripts/check-no-codex-provider-exit-suppression.mjs`
// FORBIDDEN_PATTERNS — that guard runs in `pnpm check` and MUST fail if anyone
// re-introduces them in this provider file. Do not name the deleted symbols here;
// point curious readers at the guard instead so the allowlist can stay tight.

function toTomlString(value: string): string {
  const escaped = value.replace(/[\u0000-\u001f\u007f"\\]/g, (char) => {
    switch (char) {
      case '\\':
        return '\\\\';
      case '"':
        return '\\"';
      case '\b':
        return '\\b';
      case '\t':
        return '\\t';
      case '\n':
        return '\\n';
      case '\f':
        return '\\f';
      case '\r':
        return '\\r';
      default:
        return `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`;
    }
  });
  return `"${escaped}"`;
}

function buildCodexCustomProviderArgs(baseUrl: string, authMode: CodexAuthMode): string[] {
  return [
    '--config',
    'model_provider="custom"',
    '--config',
    `model_providers.custom.base_url=${toTomlString(baseUrl)}`,
    '--config',
    'model_providers.custom.name="Custom API Key"',
    '--config',
    'model_providers.custom.wire_api="responses"',
    '--config',
    'model_providers.custom.env_key="OPENAI_API_KEY"',
    ...(authMode === 'api_key'
      ? [
          '--config',
          'model_providers.custom.requires_openai_auth=false',
          '--config',
          'model_providers.custom.env_http_headers={"OpenAI-Organization"="OPENAI_ORGANIZATION","OpenAI-Project"="OPENAI_PROJECT"}',
        ]
      : []),
  ];
}

/**
 * F320 KD-3: an official key logs in to memory only and pins the official endpoint on the command line,
 * which outranks user and trusted-project config exactly as the former custom provider's base_url did.
 */
function codexApiSharedConversationArgs(oauthTransport: string): string[] {
  const endpoint = toTomlString(CODEX_API_DEFAULT_BASE_URL);
  return [
    '--config',
    'cli_auth_credentials_store="ephemeral"',
    '--config',
    `openai_base_url=${endpoint}`,
    ...(oauthTransport === 'https' ? ['--config', `model_providers.openai_https.base_url=${endpoint}`] : []),
  ];
}

/** Create the selected API home; an official key links its conversation state to the shared root. */
function prepareCodexApiHome(home: string | null | undefined, sharedStateRoot?: string): void {
  if (!home) throw new Error('Codex account home is unavailable');
  if (sharedStateRoot) prepareCodexApiSharedConversationState(home, sharedStateRoot);
  else mkdirSync(home, { recursive: true, mode: 0o700 });
}

/** A configured sqlite_home outranks CODEX_SQLITE_HOME; only the command line outranks config files. */
function codexSqliteHomeArgs(sqliteHome: string): string[] {
  return ['--config', `sqlite_home=${toTomlString(sqliteHome)}`];
}

const CODEX_SIGNATURE_BOUNDARY_INSTRUCTION =
  'Codex output boundary: do not append the cat signature to commentary/progress messages; append it exactly once, only at the end of the final response.';

const CODEX_MCP_ROUTING_INSTRUCTION = `Codex MCP tool routing:
- Treat cat_cafe_* names in guidance as short references. Invoke the exact registered tool name and namespace from your current native tool surface.
- When functions.exec is available, discover the exact key in ALL_TOOLS and call it on tools; do not infer an unqualified tool call from prompt text.
- If Codex returns unsupported call, verify tool registration and namespace before diagnosing callback authentication.
- An absent callback token in the shell alone does not prove missing MCP credentials: a credential file or private HTTP headers may carry them.`;

const CODEX_LONG_TASK_UNIFIED_EXEC_LINE =
  '- 仅当本轮工具面提供 exec_command / write_stdin 且返回存活 session_id 时，用 write_stdin 续写。';
const CODEX_LONG_TASK_BACKGROUND_LINE =
  '- 仅当本轮工具面提供 shell 命令执行工具时：bash&/nohup/disown/setsid = 伪后台；真后台用 detached spawn + unref。';
const CODEX_LONG_TASK_HOLD_BALL_LINE =
  '- 仅当本轮工具面提供 cat_cafe_hold_ball 时，命令等待优先走 L0 §4 cat_cafe_hold_ball({ wakeWhen: { command } })；仅 detached 守护进程用 pid/log/exit 探针检查。';
const CODEX_LONG_TASK_DETACHED_ONLY_LINE =
  '- 仅当本轮工具面提供 shell 命令执行工具时，detached 守护进程用 pid/log/exit 探针检查。';

interface CodexLongTaskCapabilities {
  shellTool: boolean;
  unifiedExec: boolean;
  collabHoldBall: boolean;
}

function buildCodexLongTaskInstruction(capabilities: CodexLongTaskCapabilities): string | undefined {
  if (!capabilities.shellTool) return undefined;
  const lines: string[] = [];
  if (capabilities.unifiedExec) {
    lines.push(CODEX_LONG_TASK_UNIFIED_EXEC_LINE);
  }
  lines.push(CODEX_LONG_TASK_BACKGROUND_LINE);
  lines.push(capabilities.collabHoldBall ? CODEX_LONG_TASK_HOLD_BALL_LINE : CODEX_LONG_TASK_DETACHED_ONLY_LINE);
  return `Codex CLI 长任务纪律（仅在当前工具面确实提供对应工具时适用）:\n${lines.join('\n')}`;
}

function parseCodexConfigOverrideSafely(args: readonly string[]): Record<string, unknown> {
  try {
    return codexCliConfig(args);
  } catch {
    return {};
  }
}

function resolveCodexLongTaskCapabilities(input: {
  restrictedMode: boolean;
  userConfigArgs: readonly string[];
  requestedMcpServerNames?: readonly string[];
  allowedToolNames?: readonly string[];
}): CodexLongTaskCapabilities {
  if (input.restrictedMode) {
    return { shellTool: false, unifiedExec: false, collabHoldBall: false };
  }

  let shellTool = true;
  let unifiedExec = true;
  let userReplacedMcpServersRoot = false;

  for (let i = 0; i < input.userConfigArgs.length; i++) {
    const feature = parseCodexFeatureArg(input.userConfigArgs, i);
    if (feature) {
      const enabled = feature.form.startsWith('--enable');
      if (feature.feature === 'shell_tool') shellTool = enabled;
      if (feature.feature === 'unified_exec') unifiedExec = enabled;
      i += feature.tokenCount - 1;
      continue;
    }
    const config = parseCodexConfigArg(input.userConfigArgs, i);
    if (config) {
      if (configKey(config.expression) === 'mcp_servers') userReplacedMcpServersRoot = true;
      const parsed = parseCodexConfigOverrideSafely(['--config', config.expression]);
      const features = parsed.features;
      if (isCodexConfigObject(features)) {
        if (typeof features.shell_tool === 'boolean') shellTool = features.shell_tool;
        if (typeof features.unified_exec === 'boolean') unifiedExec = features.unified_exec;
      }
      i += config.tokenCount - 1;
    }
  }

  let collabHoldBall =
    input.requestedMcpServerNames !== undefined ? input.requestedMcpServerNames.includes('cat-cafe-collab') : true;

  if (input.requestedMcpServerNames === undefined && input.userConfigArgs.length > 0) {
    const userConfig = parseCodexConfigOverrideSafely(input.userConfigArgs);
    if (isCodexConfigObject(userConfig.mcp_servers)) {
      const collabEntry = userConfig.mcp_servers['cat-cafe-collab'];
      if (isCodexConfigObject(collabEntry) && typeof collabEntry.enabled === 'boolean') {
        collabHoldBall = collabEntry.enabled;
      } else if (userReplacedMcpServersRoot) {
        collabHoldBall = false;
      }
    }
  }

  if (input.allowedToolNames && !input.allowedToolNames.includes('cat_cafe_hold_ball')) {
    collabHoldBall = false;
  }

  return { shellTool, unifiedExec, collabHoldBall };
}

/** Build the structured Codex reasoning-effort config argument. */
export function buildCodexReasoningArgs(effortLevel: string): string[] {
  return effortLevel ? ['--config', `model_reasoning_effort=${toTomlString(effortLevel)}`] : [];
}

/**
 * Capability metadata needs a non-empty model family even when a native Codex
 * member intentionally inherits the local CLI model (represented as empty).
 * This projection never changes launch arguments or persisted member config.
 */
export function resolveCodexSchemaModelFamily(model: string | null | undefined): string {
  return model?.trim() || 'unknown';
}

/**
 * `--config` keys whose values are part of a system-owned runtime contract.
 * Free-form cliConfigArgs may override ordinary Codex preferences, but they
 * cannot replace identity/speed controls or the model/window that an
 * invocation_config binding certifies as applied before launch.
 */
const RESERVED_SYSTEM_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'developer_instructions',
  'service_tier',
  'model',
  'model_context_window',
  'model_catalog_json',
  'model_auto_compact_token_limit',
]);

function isReservedSystemConfigKey(key: string): boolean {
  return (
    RESERVED_SYSTEM_CONFIG_KEYS.has(key) ||
    isReservedCodexAppApprovalConfigKey(key) ||
    key === 'hooks' ||
    key.startsWith('hooks.') ||
    key === 'features' ||
    key === 'features.hooks' ||
    key.startsWith('features.hooks.') ||
    key === 'features.plugins' ||
    isReservedRealtimeConfigKey(key)
  );
}

/**
 * Parse every Codex CLI config spelling accepted by the installed CLI.
 * Split forms consume the following token; equals/attached forms are atomic.
 */
function parseCodexConfigArg(
  args: readonly string[],
  index: number,
): { expression: string; form: string; tokenCount: 1 | 2 } | null {
  const arg = args[index];
  if ((arg === '--config' || arg === '-c') && index + 1 < args.length) {
    return { expression: args[index + 1], form: arg, tokenCount: 2 };
  }
  if (arg.startsWith('--config=')) {
    return { expression: arg.slice('--config='.length), form: '--config=', tokenCount: 1 };
  }
  if (arg.startsWith('-c=')) {
    return { expression: arg.slice('-c='.length), form: '-c=', tokenCount: 1 };
  }
  if (arg.startsWith('-c') && arg.length > 2) {
    return { expression: arg.slice(2), form: '-c<value>', tokenCount: 1 };
  }
  return null;
}

function configKey(expression: string): string {
  const equalsIndex = expression.indexOf('=');
  return (equalsIndex === -1 ? expression : expression.slice(0, equalsIndex)).trim();
}

/** Resolve tool availability from the final CLI config, including parent-table replacement. */
function isCodexUpdatePlanEnabled(args: readonly string[]): boolean {
  try {
    const config = codexCliConfig(args);
    const tools = config.tools;
    if (!isCodexConfigObject(tools)) return false;
    const updatePlan = tools.update_plan;
    if (!isCodexConfigObject(updatePlan)) return false;
    return updatePlan.enabled === true;
  } catch {
    return false;
  }
}

/** Parse every documented/accepted spelling of Codex's model value flag. */
function parseCodexModelArg(args: readonly string[], index: number): { form: string; tokenCount: 1 | 2 } | null {
  const arg = args[index];
  if (arg === '--model' || arg === '-m') {
    return { form: arg, tokenCount: index + 1 < args.length ? 2 : 1 };
  }
  if (arg.startsWith('--model=')) return { form: '--model=', tokenCount: 1 };
  if (arg.startsWith('-m=') || (arg.startsWith('-m') && arg.length > 2)) {
    return { form: arg.startsWith('-m=') ? '-m=' : '-m<value>', tokenCount: 1 };
  }
  return null;
}

function parseCodexFeatureArg(
  args: readonly string[],
  index: number,
): { feature: string; form: string; tokenCount: 1 | 2 } | null {
  const arg = args[index];
  if ((arg === '--enable' || arg === '--disable') && index + 1 < args.length) {
    return { feature: args[index + 1], form: arg, tokenCount: 2 };
  }
  for (const form of ['--enable=', '--disable='] as const) {
    if (arg.startsWith(form)) return { feature: arg.slice(form.length), form, tokenCount: 1 };
  }
  return null;
}

/**
 * Strip reserved config keys from a pre-split cliConfigArgs array. The
 * downstream `dedup()`
 * would otherwise skip the system push for any key already in
 * userConfigKeys — silently dropping the L0 the moment a user adds the
 * same key. F291 extends the original split-form guard to every accepted
 * `--config` / `-c` spelling so typed service_tier and L0 stay authoritative.
 */
export function stripReservedCodexSystemConfigs(args: string[], catId: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--dangerously-bypass-hook-trust') {
      log.warn({ catId, key: 'hook_trust', form: args[i] }, 'cliConfigArgs override of native guard trust dropped');
      continue;
    }
    const featureArg = parseCodexFeatureArg(args, i);
    if (
      featureArg &&
      (['hooks', 'plugins'].includes(featureArg.feature) || isReservedRealtimeFeature(featureArg.feature))
    ) {
      log.warn(
        { catId, key: `features.${featureArg.feature}`, form: featureArg.form },
        'cliConfigArgs override of reserved system feature dropped',
      );
      i += featureArg.tokenCount - 1;
      continue;
    }
    const modelArg = parseCodexModelArg(args, i);
    if (modelArg) {
      log.warn({ catId, key: 'model', form: modelArg.form }, 'cliConfigArgs override of reserved system flag dropped');
      i += modelArg.tokenCount - 1;
      continue;
    }
    const parsed = parseCodexConfigArg(args, i);
    if (parsed) {
      const key = configKey(parsed.expression);
      if (key && isReservedSystemConfigKey(key)) {
        log.warn({ catId, key, form: parsed.form }, 'cliConfigArgs override of reserved system config key dropped');
        i += parsed.tokenCount - 1;
        continue;
      }
      out.push(...args.slice(i, i + parsed.tokenCount));
      i += parsed.tokenCount - 1;
      continue;
    }
    out.push(args[i]);
  }
  return out;
}

function writeCodexMcpEnvWrapper(spec: {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
}): { command: string; args: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'cat-cafe-codex-mcp-'));
  const wrapperPath = join(dir, 'mcp-env-wrapper.mjs');
  const specPath = join(dir, 'mcp-env-spec.json');
  writeFileSync(
    wrapperPath,
    [
      "import { spawn } from 'node:child_process';",
      "import { readFileSync, rmSync } from 'node:fs';",
      "import { dirname } from 'node:path';",
      'const specPath = process.argv[2];',
      'const wrapperPath = process.argv[1];',
      "const spec = JSON.parse(readFileSync(specPath, 'utf8'));",
      'try { rmSync(specPath, { force: true }); } catch {}',
      'const child = spawn(spec.command, spec.args ?? [], {',
      '  cwd: spec.cwd || process.cwd(),',
      '  env: { ...process.env, ...(spec.env ?? {}) },',
      "  stdio: 'inherit',",
      '});',
      'const cleanup = () => {',
      '  try { rmSync(wrapperPath, { force: true }); } catch {}',
      '  try { rmSync(dirname(wrapperPath), { recursive: true, force: true }); } catch {}',
      '};',
      "child.on('error', (err) => {",
      '  cleanup();',
      '  console.error(err?.stack || String(err));',
      '  process.exit(1);',
      '});',
      "child.on('exit', (code, signal) => {",
      '  cleanup();',
      '  if (signal) process.kill(process.pid, signal);',
      '  process.exit(code ?? 0);',
      '});',
      '',
    ].join('\n'),
    { encoding: 'utf8', mode: 0o600 },
  );
  writeFileSync(specPath, JSON.stringify(spec), { encoding: 'utf8', mode: 0o600 });
  return { command: resolveCatCafeNodeCommand(), args: [wrapperPath, specPath] };
}

/**
 * Render the admitted MCP inputs in Codex's native format. Callback credentials
 * and one-shot wrappers are fresh for each launch; discovery stays frozen.
 * Explicit disabled shapes continue to suppress stale native config entries.
 */
async function buildCatCafeMcpArgs(
  callbackEnv?: Record<string, string>,
  workingDirectory?: string,
  frozenInput?: CodexMcpInputPlan,
  allowedToolNames?: readonly string[],
): Promise<{
  args: string[];
  bearerEnv: Record<string, string>;
  declaredServerNames?: readonly string[];
  privateServers?: Record<string, Record<string, unknown>>;
}> {
  if (!callbackEnv) return { args: [], bearerEnv: {} };
  const captured = frozenInput ?? (await captureCodexMcpInput(callbackEnv.CAT_CAFE_CAT_ID, workingDirectory));
  const plan = allowedToolNames ? watcherMcpInput(captured, allowedToolNames) : captured;
  if (!plan.available) return { args: [], bearerEnv: {} };
  const bearerEnv: Record<string, string> = {};
  const privateServers: Record<string, Record<string, unknown>> = {};
  const args: string[] = [];
  const catId = callbackEnv.CAT_CAFE_CAT_ID;
  const allowedWorkspaceDirs = plan.allowedWorkspaceDirs;
  const resolved = plan.resolved;
  const enabledServers: string[] = [];
  const disabledServers: string[] = [];
  // F213: L4 per-invocation dummy disabled override for legacy `cat-cafe` server.
  args.push(
    '--config',
    'mcp_servers.cat-cafe.command="echo"',
    '--config',
    `mcp_servers.cat-cafe.args=[${toTomlString('legacy-shim')}]`,
    '--config',
    'mcp_servers.cat-cafe.enabled=false',
  );

  for (const s of plan.servers) {
    // Suppress disabled servers with a complete dummy shape so any stale
    // .codex/config.toml entries cannot revive. Bare `enabled=false` fails
    // Codex ≥0.142 schema validation (requires transport fields); including
    // command+args satisfies the schema — same principle as the legacy
    // `cat-cafe` shim above (L371-379).
    if (!s.enabled) {
      disabledServers.push(s.name);
      const dummyToml = /^[A-Za-z0-9_-]+$/.test(s.name) ? s.name : toTomlString(s.name);
      if (s.transport === 'streamableHttp' && s.url) {
        // URL-based disabled: emit url + enabled=false to avoid transport
        // conflict with stale config.toml URL entries — overlaying stdio
        // fields (command/args) on an existing URL TOML table causes Codex
        // CLI error "url is not supported for stdio".
        args.push(
          '--config',
          `mcp_servers.${dummyToml}.url=${toTomlString(s.url)}`,
          '--config',
          `mcp_servers.${dummyToml}.enabled=false`,
        );
      } else {
        args.push(
          '--config',
          `mcp_servers.${dummyToml}.command="echo"`,
          '--config',
          `mcp_servers.${dummyToml}.args=[${toTomlString('disabled-shim')}]`,
          '--config',
          `mcp_servers.${dummyToml}.enabled=false`,
        );
      }
      continue;
    }
    // streamableHttp: inject URL directly (Codex CLI supports `--url` / `mcp_servers.X.url`).
    // Auth: Codex uses `bearer_token_env_var` (not arbitrary headers). If the
    // descriptor has an `Authorization: Bearer <token>` header, we extract
    // the token into an env var and point `bearer_token_env_var` at it.
    if (s.transport === 'streamableHttp' && s.url) {
      enabledServers.push(s.name);
      const tomlName = /^[A-Za-z0-9_-]+$/.test(s.name) ? s.name : toTomlString(s.name);
      args.push(
        '--config',
        `mcp_servers.${tomlName}.url=${toTomlString(s.url)}`,
        '--config',
        `mcp_servers.${tomlName}.enabled=true`,
      );
      // Map Authorization: Bearer <token> → bearer_token_env_var (#1074)
      // Header lookup is case-insensitive (HTTP headers are case-insensitive per RFC 7230).
      const rawAuthHeader = s.headers
        ? Object.entries(s.headers).find(([k]) => k.toLowerCase() === 'authorization')?.[1]
        : undefined;
      if (rawAuthHeader) {
        // Ordinary environment references were expanded once during capture.
        const authHeader = rawAuthHeader;
        const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader);
        if (bearerMatch) {
          // Env var name must be collision-proof: distinct MCP names that differ
          // only by punctuation (e.g. `foo-bar` vs `foo_bar`) would otherwise
          // map to the same env var, routing one server's token to another.
          // Append a short stable hash of the raw name for uniqueness.
          const sanitized = s.name.replace(/[^A-Za-z0-9]/g, '_').toUpperCase();
          const hash = createHash('sha256').update(s.name).digest('hex').slice(0, 8);
          const envVarName = `CAT_CAFE_MCP_BEARER_${sanitized}_${hash}`;
          bearerEnv[envVarName] = bearerMatch[1];
          args.push('--config', `mcp_servers.${tomlName}.bearer_token_env_var=${toTomlString(envVarName)}`);
        }
      }
      continue;
    }

    let cmd: string | undefined;
    let cmdArgs: string[] | undefined;
    let envEntries: Record<string, string> | undefined;
    const isCatCafe = s.catCafe;
    const workingDir = s.workingDir;
    cmd = s.command;
    cmdArgs = s.args;
    if (!isCatCafe) envEntries = s.plugin ? bindPluginMcpEnvironment(s.env ?? {}, callbackEnv) : s.env;
    if (!cmd) continue;
    if (s.source === 'plugin' && callbackEnv.CAT_CAFE_MCP_TRANSPORT === 'shared') {
      // Preserve the captured launch identity until Host nomination in private RPC.
      privateServers[s.name] = {
        command: cmd,
        args: cmdArgs ?? [],
        ...(envEntries ? { env: envEntries } : {}),
        ...(workingDir ? { cwd: workingDir } : {}),
        enabled: true,
      };
      enabledServers.push(s.name);
      continue;
    }
    if (envEntries) {
      // Pooled replacement hosts rebind session paths through server.env.
      // A frozen wrapper copy would override the newly bound credential file.
      const wrapperEnv = { ...envEntries };
      for (const key of MCP_SESSION_ENV_KEYS) delete wrapperEnv[key];
      const wrapped = writeCodexMcpEnvWrapper({
        command: cmd,
        args: cmdArgs ?? [],
        env: wrapperEnv,
        ...(workingDir ? { cwd: workingDir } : {}),
      });
      cmd = wrapped.command;
      cmdArgs = wrapped.args;
    }
    enabledServers.push(s.name);

    const tomlName = /^[A-Za-z0-9_-]+$/.test(s.name) ? s.name : toTomlString(s.name);
    args.push(
      '--config',
      `mcp_servers.${tomlName}.command=${toTomlString(cmd)}`,
      '--config',
      `mcp_servers.${tomlName}.args=[${(cmdArgs ?? []).map(toTomlString).join(', ')}]`,
      '--config',
      `mcp_servers.${tomlName}.enabled=true`,
    );
    for (const key of MCP_SESSION_ENV_KEYS) {
      const value = envEntries?.[key];
      if (value) args.push('--config', `mcp_servers.${tomlName}.env.${key}=${toTomlString(value)}`);
    }
    if (isCatCafe) {
      if (allowedToolNames)
        args.push(
          '--config',
          `mcp_servers.${tomlName}.env.CAT_CAFE_ALLOWED_TOOL_NAMES=${toTomlString(JSON.stringify(allowedToolNames))}`,
        );
      args.push('--config', `mcp_servers.${tomlName}.default_tools_approval_mode="approve"`);
      args.push('--config', `mcp_servers.${tomlName}.env.ALLOWED_WORKSPACE_DIRS=${toTomlString(allowedWorkspaceDirs)}`);
      for (const key of [...MCP_CALLBACK_ENV_KEYS, ...MCP_SESSION_ENV_KEYS]) {
        const value = callbackEnv[key];
        if (value) args.push('--config', `mcp_servers.${tomlName}.env.${key}=${toTomlString(value)}`);
      }
    }
  }
  log.debug(
    {
      provider: 'codex',
      catId,
      resolvedFrom: resolved ? 'capabilities.json' : 'fallback',
      enabledServers,
      disabledServers,
      totalArgs: args.length,
    },
    '#712: MCP invoke-time injection',
  );
  return {
    args: codexMcpConfigArgs(args, callbackEnv),
    bearerEnv,
    privateServers,
    declaredServerNames: [...new Set(enabledServers)].sort(),
  };
}

export function isGitRepositoryPath(workingDirectory: string): boolean {
  let current = resolve(workingDirectory);
  while (true) {
    if (existsSync(join(current, '.git'))) {
      return true;
    }

    const root = parse(current).root;
    if (current === root) {
      return false;
    }

    const parent = dirname(current);
    if (parent === current) {
      return false;
    }
    current = parent;
  }
}

function buildGitRepoArgs(workingDirectory?: string): string[] {
  const repoCheckDir = workingDirectory ?? process.cwd();
  return isGitRepositoryPath(repoCheckDir) ? [] : ['--skip-git-repo-check'];
}

/** Keep only app-server/global config flags; exec-only prompt/image flags use protocol params. */
export function buildCodexAppServerArgs(args: readonly string[]): string[] {
  const out = ['app-server', '--stdio'];
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    const config = parseCodexConfigArg(args, index);
    if (config) {
      out.push('--config', config.expression);
      index += config.tokenCount - 1;
    } else if (flag === '--config' || flag === '-c') {
      throw new Error('codex_account_config_invalid');
    } else if (flag === '--profile' || flag === '-p' || flag.startsWith('--profile=') || /^-p./.test(flag)) {
      throw new Error('codex_app_server_profile_unsupported');
    } else {
      const feature = parseCodexFeatureArg(args, index);
      if (feature) {
        out.push(feature.form.startsWith('--enable') ? '--enable' : '--disable', feature.feature);
        index += feature.tokenCount - 1;
      }
    }
  }
  return out;
}

function readInitializedProviderVersion(value: unknown): string {
  if (!isCodexConfigObject(value)) return 'unknown';
  const serverInfo = value.serverInfo;
  if (!isCodexConfigObject(serverInfo) || typeof serverInfo.version !== 'string') return 'unknown';
  return serverInfo.version.slice(0, 160);
}

/**
 * Service for invoking Codex via CLI subprocess.
 * Uses ChatGPT Plus/Pro subscription instead of API key.
 */
export class CodexAgentService implements AgentService {
  readonly catId: CatId;
  private readonly spawnFn: SpawnFn | undefined;

  /**
   * #1838: on Windows a turn's provider starts either through the exec_json CLI path or a direct
   * app_server session, both with the turn's invocationId; the unix-socket pool never runs there.
   * An injected spawnFn owns its own process.
   */
  get windowsProviderHosts(): boolean {
    return this.spawnFn === undefined;
  }
  private readonly model: string;
  private readonly auditLog: AuditLogSink;
  private readonly rawArchive: RawArchiveSink;
  private readonly contextSnapshotResolver: CodexSessionContextSnapshotResolver;
  private readonly cliCommand: string;
  private readonly nativeShellSafetyCheck: boolean;
  private readonly carrierMode: CodexCarrierMode;
  private readonly approvalSurface: CodexApprovalSurface;
  private readonly appServerHostPool: CodexAppServerHostPool | undefined;
  private readonly appServerStartupRecovery:
    | import('./codex-startup-recovery.js').CodexStartupRecoveryOptions
    | undefined;
  private apiKeyIsolationHome: string | undefined;
  private readonly nativeRealtimeCompanionEnabled: boolean;
  /** F203 Phase C: compiles per-cat L0 → OpenAI developer role (-c). */
  private readonly l0CompilerFn: typeof compileL0ViaSubprocess;

  constructor(options?: CodexAgentServiceOptions) {
    this.catId = options?.catId ?? createCatId('codex');
    this.spawnFn = options?.spawnFn;
    this.l0CompilerFn = options?.l0CompilerFn ?? compileL0ViaSubprocess;
    this.model = options?.model ?? getCatModel(this.catId as string);
    this.auditLog = options?.auditLog ?? getEventAuditLog();
    this.rawArchive = options?.rawArchive ?? new CliRawArchive();
    this.contextSnapshotResolver = options?.contextSnapshotResolver ?? createCodexSessionContextSnapshotResolver();
    this.cliCommand = options?.cliCommand ?? 'codex';
    this.nativeShellSafetyCheck = options?.nativeShellSafetyCheck ?? false;
    this.carrierMode = options?.carrierMode ?? 'exec_json';
    // Clowder AI currently has no synchronous approval request/response surface.
    // Keep this explicit so a future interactive bridge changes provenance rather
    // than relying on transport names or timing heuristics.
    this.approvalSurface = options?.approvalSurface ?? 'unavailable';
    this.appServerHostPool = options?.appServerHostPool;
    this.appServerStartupRecovery = options?.appServerStartupRecovery;
    this.nativeRealtimeCompanionEnabled = options?.nativeRealtimeCompanionEnabled ?? false;
  }

  private getApiKeyIsolationHome(): string {
    if (this.apiKeyIsolationHome) return this.apiKeyIsolationHome;
    const root = resolveCodexApiKeyIsolationRoot();
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.apiKeyIsolationHome = mkdtempSync(join(root, `${this.catId}-`));
    return this.apiKeyIsolationHome;
  }

  implementationSnapshot() {
    return Object.freeze({
      key: 'builtin:codex',
      generation: agentServiceGeneration(this),
      clientId: 'openai' as const,
    });
  }

  /** F203 Phase C — this service injects L0 via `-c developer_instructions=` (Task 4). */
  injectsL0Natively(): boolean {
    return true;
  }

  async captureInvocationOptions(input: Parameters<NonNullable<AgentService['captureInvocationOptions']>>[0]) {
    if (
      input.toolExecutionPolicy?.mode === 'read_only' ||
      input.toolExecutionPolicy?.mode === 'plugin_native' ||
      input.liveCompanion
    )
      return {};
    return { frozenCodexMcpInput: await captureCodexMcpInput(this.catId, input.workingDirectory) };
  }

  supportsToolExecutionPolicy(policy: ToolExecutionPolicy): boolean {
    if (policy.mode === 'watcher_panel')
      return this.carrierMode === 'app_server' && (policy.allowedToolNames?.length ?? 0) > 0;
    if (policy.mode === 'watcher') return this.carrierMode === 'app_server';
    // exec_json has the proven --ignore-user-config + empty MCP hard fence.
    // app-server 0.144.4 exposes no equivalent ignore-user-config flag, so a
    // read-only supplement must fail before model launch instead of trusting
    // sandbox alone while user-configured MCP tools may still load.
    return (policy.mode === 'read_only' || policy.mode === 'plugin_native') && this.carrierMode === 'exec_json';
  }

  boundedWatcherSessionCapability(): import('@cat-cafe/shared').WatcherCapability {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major! < 24 || (major === 24 && minor! < 5))
      return { supported: false, reason: '守望请求限额需要 Node 24.5 或更新版本' };
    return this.carrierMode === 'app_server'
      ? { supported: true, mechanism: 'native_revert', maxWorkingContextTokens: 30000, toolPolicy: 'watcher' }
      : { supported: false, reason: '此运行方式尚不支持有界续用会话' };
  }

  watcherMemberCapability(): import('@cat-cafe/shared').WatcherMemberCapability {
    return this.carrierMode === 'app_server'
      ? { supported: true, context: 'ordinary', readOnly: 'tools' }
      : { supported: false, reason: '此运行方式的守望读取尚未接通' };
  }

  freshnessCarrierCapability(
    options?: Pick<AgentServiceOptions, 'liveCompanion' | 'requiredTools'>,
  ): AgentFreshnessCarrierCapability {
    return options?.liveCompanion || (options?.requiredTools?.length ?? 0) > 0 || this.carrierMode === 'app_server'
      ? {
          provider: 'openai_codex',
          carrier: 'codex_app_server',
          deliverySemantics: 'exact_active_turn',
          activeInvocationGuidance: 'supported',
        }
      : {
          provider: 'openai_codex',
          carrier: 'codex_exec_json',
          deliverySemantics: 'unsupported',
          activeInvocationGuidance: 'unsupported',
        };
  }

  async requestNativeCompaction(input: {
    readonly sessionId: string;
    readonly invocationId: string;
    readonly timeoutMs: number;
  }): Promise<ProviderCompactionObservation> {
    if (this.carrierMode !== 'app_server' || !this.appServerHostPool) {
      throw new Error('codex_native_compaction_unsupported');
    }
    const options = resolveCodexAppServerControlOptions(this.appServerHostPool, input.sessionId, input.invocationId);
    if (!options) throw new Error('codex_native_session_owner_unavailable');
    const wire = bindCodexAccountConfiguration(await this.appServerHostPool.createSession(options), options);
    return requestCodexAppServerCompaction({ wire, threadId: input.sessionId, timeoutMs: input.timeoutMs });
  }

  async requestNativeGoal(input: {
    readonly sessionId: string;
    readonly invocationId: string;
    readonly timeoutMs: number;
    readonly request: ProviderNativeGoalRequest;
  }): Promise<ProviderNativeGoal> {
    if (this.carrierMode !== 'app_server' || !this.appServerHostPool) {
      throw new Error('codex_native_goal_unsupported');
    }
    const options = resolveCodexAppServerControlOptions(this.appServerHostPool, input.sessionId, input.invocationId);
    if (!options) throw new Error('codex_native_session_owner_unavailable');
    const wire = bindCodexAccountConfiguration(await this.appServerHostPool.createSession(options), options);
    return requestCodexAppServerGoal({
      wire,
      threadId: input.sessionId,
      timeoutMs: input.timeoutMs,
      request: input.request,
    });
  }

  async requestNativeReview(input: {
    readonly sessionId: string;
    readonly invocationId: string;
    readonly timeoutMs: number;
    readonly request: ProviderNativeReviewRequest;
    readonly onUpdate?: (review: ProviderNativeReview) => void | Promise<void>;
  }): Promise<ProviderNativeReview> {
    if (this.carrierMode !== 'app_server' || !this.appServerHostPool) {
      throw new Error('codex_native_review_unsupported');
    }
    const options = resolveCodexAppServerControlOptions(this.appServerHostPool, input.sessionId, input.invocationId);
    if (!options) throw new Error('codex_native_session_owner_unavailable');
    const wire = bindCodexAccountConfiguration(await this.appServerHostPool.createSession(options), options);
    return requestCodexAppServerReview({
      wire,
      threadId: input.sessionId,
      timeoutMs: input.timeoutMs,
      request: input.request,
      onUpdate: input.onUpdate,
    });
  }

  async openNativeRealtimeCompanion(input: {
    readonly sessionId: string;
    readonly invocationId: string;
    readonly consumer: ProviderNativeRealtimeConsumer;
    readonly startupTimeoutMs: number;
    readonly maxDurationMs: number;
    readonly onEvent?: (event: ProviderNativeRealtimeEvent) => void | Promise<void>;
  }): Promise<ProviderNativeRealtimeSession> {
    if (this.carrierMode !== 'app_server' || !this.appServerHostPool) {
      throw new Error('codex_native_realtime_companion_unsupported');
    }
    const options = resolveCodexAppServerControlOptions(this.appServerHostPool, input.sessionId, input.invocationId);
    if (!options) throw new Error('codex_native_session_owner_unavailable');
    const wire = bindCodexAccountConfiguration(await this.appServerHostPool.createSessionAttachment(options), options);
    const companion = await openCodexAppServerRealtimeCompanion({
      wire,
      threadId: input.sessionId,
      consumer: input.consumer,
      startupTimeoutMs: input.startupTimeoutMs,
      maxDurationMs: input.maxDurationMs,
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    });
    return { ...companion, ...(options.executionAccount ? { executionAccount: options.executionAccount } : {}) };
  }

  async requestNativeStatus(input: {
    readonly sessionId: string;
    readonly invocationId: string;
    readonly timeoutMs: number;
    readonly cwd?: string;
  }): Promise<ProviderNativeStatus> {
    if (this.carrierMode !== 'app_server' || !this.appServerHostPool) {
      throw new Error('codex_native_status_unsupported');
    }
    const options = resolveCodexAppServerControlOptions(this.appServerHostPool, input.sessionId, input.invocationId);
    if (!options) throw new Error('codex_native_session_owner_unavailable');
    const wire = bindCodexAccountConfiguration(await this.appServerHostPool.createSession(options), options);
    return requestCodexAppServerStatus({
      wire,
      threadId: input.sessionId,
      timeoutMs: input.timeoutMs,
      ...(input.cwd ? { cwd: input.cwd } : {}),
    });
  }

  async inspectLocalSession(input: LocalSessionReadInput & { sessionId: string }) {
    return this.readLocalSessionMetadata(input, (client) => inspectCodexImportSession(client, input.sessionId));
  }

  async listLocalSessions(input: LocalSessionReadInput & { limit: number }) {
    return this.readLocalSessionMetadata(input, (client) => listCodexImportSessions(client, input.limit));
  }

  private async readLocalSessionMetadata<T>(
    input: LocalSessionReadInput,
    read: (client: CodexAppServerNativeRpcClient) => Promise<T>,
  ): Promise<T> {
    const { apiSharedStateRoot, ...launch } = await this.prepareCapabilityLaunch(
      input.cwd,
      input.account,
      input.cliConfigArgs,
      true,
    );
    if (launch.env?.CODEX_AUTH_MODE === 'api_key') prepareCodexApiHome(launch.env.CODEX_HOME, apiSharedStateRoot);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('Session check timed out')), input.timeoutMs);
    const options = { ...launch, invocationId: input.invocationId, signal: controller.signal };
    const acquisition = createDirectAgentCarrierSession(options);
    void acquisition
      .then(async (wire) => {
        if (controller.signal.aborted) await wire.close().catch(async () => wire.terminate?.());
      })
      .catch(() => {});
    try {
      const wire = bindCodexAccountConfiguration(await waitForAbort(acquisition, controller.signal), options);
      return await runCodexAppServerInitializedRpc({
        wire,
        signal: controller.signal,
        timeoutMs: input.timeoutMs,
        run: read,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  async requestNativeCapabilitySource(input: {
    readonly invocationId: string;
    readonly timeoutMs: number;
    readonly cwd: string;
    readonly account?: RuntimeProviderProfile;
    readonly cliConfigArgs?: readonly string[];
  }): Promise<ProviderNativeCapabilitySource> {
    if (this.carrierMode !== 'app_server' || !this.appServerHostPool) {
      throw new Error('codex_native_capability_source_unsupported');
    }
    const { apiSharedStateRoot, ...launchConfiguration } = await this.prepareCapabilityLaunch(
      input.cwd,
      input.account,
      input.cliConfigArgs,
    );
    // The native CLI creates an implicit home, but refuses a missing explicit one.
    if (launchConfiguration.env?.CODEX_AUTH_MODE === 'api_key')
      prepareCodexApiHome(launchConfiguration.env.CODEX_HOME, apiSharedStateRoot);
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(new Error('authoritative_native_capability_source_timeout')),
      Math.max(1, input.timeoutMs),
    );
    timeout.unref?.();
    const acquisition = this.appServerHostPool.createSession({
      ...launchConfiguration,
      invocationId: input.invocationId,
      signal: controller.signal,
    });
    void acquisition
      .then(async (wire) => {
        if (controller.signal.aborted) await wire.close().catch(async () => wire.terminate?.());
      })
      .catch(() => {});
    try {
      const wire = bindCodexAccountConfiguration(await waitForAbort(acquisition, controller.signal), {
        ...launchConfiguration,
        invocationId: input.invocationId,
      });
      const observedAt = new Date().toISOString();
      return await runCodexAppServerInitializedRpc({
        wire,
        timeoutMs: input.timeoutMs,
        signal: controller.signal,
        run: async (client, initialized) => {
          return collectCodexCapabilitySource({
            cwd: input.cwd,
            providerVersion: readInitializedProviderVersion(initialized),
            observedAt,
            request: client.request,
          });
        },
      });
    } finally {
      clearTimeout(timeout);
    }
  }

  private async prepareCapabilityLaunch(
    cwd: string,
    account?: RuntimeProviderProfile,
    cliConfigArgs: readonly string[] = [],
    localInspection = false,
  ): Promise<
    Pick<AgentCarrierSessionOptions, 'command' | 'args' | 'cwd' | 'env' | 'inheritParentEnv'> & {
      readonly apiSharedStateRoot?: string;
    }
  > {
    if (!localInspection && (this.carrierMode !== 'app_server' || !this.appServerHostPool))
      throw new Error('codex_native_capability_source_unsupported');
    const nativeTool = usesNativeToolConfiguration(catRegistry.tryGet(this.catId)?.config);
    const selected = (nativeTool ? undefined : account) ?? {
      id: 'codex',
      authType: 'oauth' as const,
      client: 'openai' as const,
      ...(nativeTool ? { syntheticNative: true } : {}),
    };
    const explicitApiAccount = selected.authType === 'api_key' && !selected.syntheticNative;
    if (explicitApiAccount && !selected.apiKey)
      throw new Error('codex_native_capability_source_credentials_unavailable');
    const accountEnv = Object.fromEntries(
      Object.entries(selected.envVars ?? {}).filter(
        ([key, value]) =>
          /^[A-Z_][A-Za-z0-9_]*$/.test(key) && !key.startsWith('CAT_CAFE_') && !hasSupportedEnvTemplate(value),
      ),
    );
    const mapped = explicitApiAccount
      ? resolveEnvMap(
          'openai',
          undefined,
          { apiKey: selected.apiKey, baseUrl: selected.baseUrl, baseModel: this.model },
          extractUserEnvTemplates(selected.envVars ?? {}),
        )
      : {};
    const customBaseUrl =
      (mapped.OPENAI_BASE_URL ?? mapped.OPENAI_API_BASE ?? accountEnv.OPENAI_BASE_URL ?? accountEnv.OPENAI_API_BASE) ||
      (explicitApiAccount ? CODEX_API_DEFAULT_BASE_URL : undefined);
    const selectedApiEnv = { ...mapped, ...accountEnv };
    const env = Object.fromEntries(
      Object.entries(buildChildEnv(selectedApiEnv, { workingDirectory: cwd })).filter(
        (entry): entry is [string, string] => entry[1] !== undefined,
      ),
    );
    const descriptor = resolveCodexAccountLaunch(selected, { cwd, env });
    if (codexUsesSharedState(descriptor))
      assertCodexSharedStateRoots(descriptor.accountOwnerRoot, { launch: descriptor });
    if (descriptor.managed) await assertCodexManagedPlatformSupport(descriptor.credentialHome, this.cliCommand);
    const apiSharedConversations =
      explicitApiAccount && codexApiSharesConversationState(descriptor.authMode, customBaseUrl);
    const apiSharedRoots = apiSharedConversations
      ? resolveCodexSharedStateRoots(descriptor.accountOwnerRoot)
      : undefined;
    const args = ['app-server', '--stdio'];
    if (apiSharedRoots)
      args.push(
        '--config',
        'model_provider="openai"',
        ...codexApiSharedConversationArgs('builtin'),
        ...codexSqliteHomeArgs(apiSharedRoots.sqliteHome),
      );
    else if (descriptor.authMode === 'api_key') {
      if (customBaseUrl) args.push(...buildCodexCustomProviderArgs(customBaseUrl, 'api_key'));
    } else if (descriptor.authMode === 'oauth') args.push('--config', 'model_provider="openai"');
    const memberConfigArgs = stripReservedCodexSystemConfigs(
      cliConfigArgs.flatMap((arg) => arg.trim().split(/\s+/)),
      this.catId as string,
    );
    args.push(
      ...buildCodexAppServerArgs(memberConfigArgs).slice(2),
      ...CODEX_DESKTOP_ISOLATION_ARGS,
      ...codexManagedLaunchArgs(descriptor, memberConfigArgs),
    );
    if (customBaseUrl) {
      delete env.OPENAI_BASE_URL;
      delete env.OPENAI_API_BASE;
      delete selectedApiEnv.OPENAI_BASE_URL;
      delete selectedApiEnv.OPENAI_API_BASE;
      // F325: the endpoint now travels as --config; the egress meter still reads it from here.
      env[MODEL_ENDPOINT_ENV] = customBaseUrl;
    }
    const executionHome =
      descriptor.authMode === 'api_key' && customBaseUrl
        ? resolveCodexApiExecutionHome(descriptor, customBaseUrl, cwd, env)
        : undefined;
    if (executionHome) {
      env.HOME = dirname(executionHome);
      if (process.platform === 'win32') env.USERPROFILE = env.HOME;
    }
    return {
      command: this.cliCommand,
      args,
      cwd,
      inheritParentEnv: false,
      env: withoutSessionScopedHostEnv(
        await prepareCodexEnvironment(
          finalizeCodexAccountEnvironment(descriptor, {
            env,
            selectedApiEnv,
            memberConfigArgs,
            args,
            cwd,
            ...(executionHome ? { executionHome } : {}),
            ...(apiSharedRoots ? { sharedConversationRoots: apiSharedRoots } : {}),
          }),
          { workingDirectory: cwd },
        ),
      ),
      ...(apiSharedRoots ? { apiSharedStateRoot: apiSharedRoots.stateRoot } : {}),
    };
  }

  async requestNativeFork(input: {
    readonly sessionId: string;
    readonly invocationId: string;
    readonly timeoutMs: number;
  }): Promise<ProviderNativeThreadFork> {
    if (this.carrierMode !== 'app_server' || !this.appServerHostPool) {
      throw new Error('codex_native_fork_unsupported');
    }
    const options = resolveCodexAppServerControlOptions(this.appServerHostPool, input.sessionId, input.invocationId);
    if (!options) throw new Error('codex_native_session_owner_unavailable');
    const wire = bindCodexAccountConfiguration(await this.appServerHostPool.createSession(options), options);
    return requestCodexAppServerFork({ wire, threadId: input.sessionId, timeoutMs: input.timeoutMs });
  }

  contextCapability(): import('../../types.js').AgentContextCapability {
    return this.carrierMode === 'app_server'
      ? {
          provider: 'openai',
          carrier: 'app_server',
          reportsRuntimeWindow: false,
          authoritativeUsage: false,
          usageTelemetry: 'unavailable',
          nativeWindowControl: false,
          nativeCompressionControl: false,
          // F296 B4b: earned by dynamic proof, not by a schema enum. Gate 0
          // (2026-08-20, codex-cli 0.147.0) observed a real `contextCompaction`
          // item with binding `(threadId, turnId, item.id)` and a consumable
          // window before the next `turn/start`. See
          // docs/features/evidence/F296/gate0-app-server-dynamic-probe.md.
          observesCompression: true,
          reason: 'Codex app-server compaction observed dynamically (F296 B4 Gate 0); usage telemetry still unproven',
        }
      : {
          provider: 'openai',
          carrier: 'exec_json',
          reportsRuntimeWindow: true,
          authoritativeUsage: true,
          usageTelemetry: 'available',
          nativeWindowControl: true,
          nativeCompressionControl: true,
          observesCompression: true,
          reason: 'codex exec session snapshot reports current usage and window',
        };
  }

  contextBindingForCapacity(capacity: AgentContextCapacity): AgentContextBinding | undefined {
    if (this.carrierMode !== 'exec_json' || capacity.windowTokens <= 0) return undefined;
    return {
      model: this.model,
      windowTokens: capacity.windowTokens,
      source: 'invocation_config',
    };
  }

  /**
   * F203 Phase C: compile per-cat L0 → `-c developer_instructions=` argv
   * (S4-verified, 砚砚 62b9255e2 — enters the OpenAI `developer` role,
   * additive, NOT replacing Codex's base instructions; per-invocation argv,
   * NOT ~/.codex/config.toml which would race @codex/@gpt52/@spark).
   * fail-closed: on compile failure return an error descriptor (caller yields
   * error + done + return, mirroring the CLI-not-found path) — a missing L0
   * = a cat with no identity/家规, strictly worse than a failed invocation.
   */
  private async compileDeveloperInstructions(
    cliModel: string,
    userId?: string,
    projection: 'owner' | 'public' | 'scoped-member' = 'owner',
    frozenInput?: AgentServiceOptions['frozenL0Input'],
    longTaskInstruction?: string,
  ): Promise<{ value: string } | { error: string; metadata: MessageMetadata }> {
    try {
      const compiledL0 = await this.l0CompilerFn({
        catId: this.catId as string,
        userId,
        projection,
        frozenInput,
        requireFrozenInput: true,
      });
      const separator = compiledL0.endsWith('\n') ? '\n' : '\n\n';
      const providerInstructions = `${compiledL0}${separator}${CODEX_SIGNATURE_BOUNDARY_INSTRUCTION}`;
      if (projection !== 'owner') {
        return { value: providerInstructions };
      }
      const parts = [providerInstructions, CODEX_MCP_ROUTING_INSTRUCTION];
      if (longTaskInstruction) {
        parts.push(longTaskInstruction);
      }
      return { value: parts.join('\n\n') };
    } catch (err) {
      return {
        error: `L0 compile failed for ${this.catId as string}: ${(err as Error).message}`,
        metadata: { provider: 'openai', model: cliModel },
      };
    }
  }

  async *invoke(prompt: string, options?: AgentServiceOptions): AsyncIterable<AgentMessage> {
    yield* this.invokeInternal({ kind: 'frozen', prompt }, options);
  }

  /**
   * F296 B4a: app-server invocation whose prompt bytes are minted only after the
   * provider continuity verdict.
   *
   * Declared because Gate 0 (2026-08-20, codex-cli 0.147.0) dynamically proved
   * that `thread/start` / `thread/resume` return a trustworthy runtime id
   * strictly before `turn/start`. Any other carrier has no such seam, so it is
   * rejected here rather than silently degraded to a frozen prompt.
   */
  async *invokeWithContinuityPreflight(
    preflight: ProviderContinuityPreflight,
    options?: AgentServiceOptions,
  ): AsyncIterable<AgentMessage> {
    yield* this.invokeInternal({ kind: 'preflight', settle: (input) => preflight.settle(input) }, options);
  }

  private async *invokeInternal(
    promptSource: CodexAppServerPromptSource,
    options?: AgentServiceOptions,
  ): AsyncIterable<AgentMessage> {
    const admittedOptions = { ...options, codexLaunchPolicy: options?.codexLaunchPolicy ?? captureCodexLaunchPolicy() };
    if (
      !admittedOptions.frozenCodexMcpInput &&
      admittedOptions.callbackEnv &&
      admittedOptions.toolExecutionPolicy?.mode !== 'read_only' &&
      admittedOptions.toolExecutionPolicy?.mode !== 'plugin_native' &&
      !admittedOptions.pluginNativeLaunch &&
      !admittedOptions.liveCompanion
    ) {
      admittedOptions.frozenCodexMcpInput = await captureCodexMcpInput(
        admittedOptions.callbackEnv.CAT_CAFE_CAT_ID,
        admittedOptions.workingDirectory,
      );
    }
    if (!admittedOptions.pluginNativeLaunch && admittedOptions.toolExecutionPolicy?.mode !== 'plugin_native') {
      yield* this.invokePrepared(promptSource, admittedOptions);
      return;
    }
    const native = await prepareCodexNativeLaunch(
      admittedOptions,
      this.carrierMode,
      promptSource.kind === 'frozen',
      this.catId,
      admittedOptions.callbackEnv?.CAT_CAFE_OPENAI_MODEL_OVERRIDE ??
        admittedOptions.executionPreferences?.model ??
        (catRegistry.tryGet(this.catId)?.config.configurationSource === 'native_tool'
          ? getCatModel(this.catId)
          : this.model),
    );
    try {
      for await (const message of this.invokePrepared(promptSource, native.options, native)) {
        await native.assertCurrent();
        yield message;
      }
    } finally {
      native.dispose();
    }
  }

  private async *invokePrepared(
    promptSource: CodexAppServerPromptSource,
    options?: AgentServiceOptions,
    native?: PreparedCodexNativeLaunch,
  ): AsyncIterable<AgentMessage> {
    const launchPolicy = options?.codexLaunchPolicy;
    if (!launchPolicy) throw new Error('codex_launch_policy_unavailable');
    // The preflight seam exists only on app_server. Fail closed instead of
    // quietly falling back to a prompt frozen before the provider verdict.
    const requiredTools = normalizeRequiredTools(options?.requiredTools);
    const carrierMode =
      options?.requireExactResume || options?.liveCompanion || requiredTools.length > 0
        ? 'app_server'
        : this.carrierMode;
    if (promptSource.kind === 'preflight' && carrierMode !== 'app_server') {
      throw new Error('codex_continuity_preflight_requires_app_server');
    }
    const readOnly = options?.toolExecutionPolicy?.mode === 'read_only';
    const watcherPanel = options?.toolExecutionPolicy?.mode === 'watcher_panel';
    if (watcherPanel && !this.supportsToolExecutionPolicy(options.toolExecutionPolicy!))
      throw new Error('watcher_panel_carrier_unsupported');
    const watcher = options?.boundedWatcher;
    if (options?.toolExecutionPolicy?.mode === 'watcher' && !watcher) throw new Error('watcher_host_port_required');
    if (watcher && (options?.toolExecutionPolicy?.mode !== 'watcher' || carrierMode !== 'app_server'))
      throw new Error('watcher_carrier_unsupported');
    const live = options?.liveCompanion;
    if (live && (!live.configure || !options?.callbackEnv)) throw new Error('Live Host credentials unavailable');
    const liveConfig = watcher?.config ?? (live ? await live.configure?.(options?.callbackEnv!) : undefined);
    // Codex CLI has no system prompt flag; prepend identity to prompt text.
    // In preflight mode the identity prepend has to ride along inside `settle`,
    // because the bytes do not exist until the verdict is in.
    const applyIdentity = (text: string): string =>
      options?.systemPrompt ? `${options.systemPrompt}\n\n${text}` : text;
    const effectivePromptSource: CodexAppServerPromptSource =
      promptSource.kind === 'frozen'
        ? { kind: 'frozen', prompt: applyIdentity(promptSource.prompt) }
        : {
            kind: 'preflight',
            settle: async (input) => ({ prompt: applyIdentity((await promptSource.settle(input)).prompt) }),
          };
    /** exec_json can only carry frozen bytes; undefined means "preflight, app_server only". */
    const execStdinInput = effectivePromptSource.kind === 'frozen' ? effectivePromptSource.prompt : undefined;
    const nativeTool = options?.executionPreferences
      ? options.executionPreferences.configurationSource === 'native_tool'
      : catRegistry.tryGet(this.catId)?.config.configurationSource === 'native_tool';
    const nativeAuthentication =
      options?.executionPreferences?.nativeAuthentication ??
      usesNativeToolConfiguration(catRegistry.tryGet(this.catId)?.config);
    const effectiveModel =
      native?.model ??
      options?.callbackEnv?.CAT_CAFE_OPENAI_MODEL_OVERRIDE ??
      options?.executionPreferences?.model ??
      (nativeTool ? getCatModel(this.catId) : this.model);
    const imagePaths = native
      ? []
      : await extractTrustedImagePaths(options?.contentBlocks, options?.uploadDir, options?.resolveTrustedImagePath);
    const imageArgs = imagePaths.flatMap((path) => ['--image', path]);

    const sandboxMode = readOnly || live || native || watcher || watcherPanel ? 'read-only' : launchPolicy.sandboxMode;
    const approvalPolicy =
      readOnly || live || native || watcher || watcherPanel ? 'never' : launchPolicy.approvalPolicy;
    const inheritedEffort =
      options?.executionPreferences?.effort ?? getCatEffort(this.catId as string, undefined, 'openai', effectiveModel);
    const effortLevel =
      nativeTool && !inheritedEffort && !options?.reasoningEffortOverride
        ? ''
        : resolveCliEffortOverride('openai', effectiveModel, inheritedEffort, options?.reasoningEffortOverride)
            .effective;
    const reasoningArgs = buildCodexReasoningArgs(effortLevel);
    const sandboxConfigArgs = ['--config', `sandbox_mode=${toTomlString(sandboxMode)}`];
    const approvalArgs = ['--config', `approval_policy="${approvalPolicy}"`];
    // #1381: inject the config-owned RAW/NATIVE window, never the
    // effective/pinned capacity — Codex reports back
    // `native * effective_context_window_percent`, so injecting the pinned
    // value recursed (258400 → 245480 → 233206 → …). An explicit null means
    // this invocation has no config-owned window (report/pin-derived) and
    // nothing may be injected; undefined is a legacy caller without an
    // invocation snapshot and keeps the pre-#1381 contextCapacity behavior.
    const nativeWindowTokens =
      options?.contextNativeWindowTokens !== undefined
        ? options.contextNativeWindowTokens
        : options?.contextCapacity?.windowTokens;
    const contextWindow =
      carrierMode === 'exec_json' && nativeWindowTokens != null && nativeWindowTokens > 0
        ? nativeWindowTokens
        : undefined;
    const contextWindowArgs: string[] =
      contextWindow != null
        ? [
            '--config',
            `model_context_window=${contextWindow}`,
            '--config',
            `model_auto_compact_token_limit=${deriveAutoCompactTokenLimit(contextWindow)}`,
          ]
        : [];
    // #712: Inject ALL enabled MCP servers from capabilities.json at invoke time.
    const appServerHostPool = this.appServerHostPool;
    const wantsPooledAppServer =
      carrierMode === 'app_server' &&
      process.platform !== 'win32' &&
      !readOnly &&
      !live &&
      !watcher &&
      !watcherPanel &&
      !isInvocationBoundMcpLaunch(options?.callbackEnv) &&
      !options?.agentCarrierSessionFactory &&
      !!appServerHostPool;
    const callbackHasInvocationCredentials =
      !!options?.callbackEnv?.CAT_CAFE_INVOCATION_ID && !!options?.callbackEnv?.CAT_CAFE_CALLBACK_TOKEN;
    const credentialNamespace = `codex:${this.catId}`;
    let pooledCredentialEnv: PreparedCredentialEnv | null = null;
    if (wantsPooledAppServer && callbackHasInvocationCredentials) {
      pooledCredentialEnv = resolveSessionCredentialFile(credentialNamespace, options?.callbackEnv, options?.sessionId);
    }
    // If credentials were expected but the owner-only refresh file could not be
    // prepared, retain the existing per-invocation carrier instead of launching
    // a pooled session whose MCP callbacks would be stale or unconfigured.
    const usePooledAppServer =
      wantsPooledAppServer && (!callbackHasInvocationCredentials || pooledCredentialEnv !== null);
    let mcpCallbackEnv =
      watcherPanel && options?.callbackEnv
        ? { ...options.callbackEnv, CAT_CAFE_MCP_TRANSPORT: 'stdio' }
        : usePooledAppServer
          ? withoutFrozenInvocationCredentials(pooledCredentialEnv?.env ?? options?.callbackEnv)
          : carrierMode === 'exec_json' && options?.callbackEnv?.CAT_CAFE_MCP_TRANSPORT === 'shared'
            ? { ...options.callbackEnv, CAT_CAFE_MCP_TRANSPORT: 'stdio' }
            : options?.callbackEnv;
    if (!native && !readOnly && !liveConfig && mcpCallbackEnv?.CAT_CAFE_MCP_TRANSPORT === 'shared') {
      const conflict = await findCodexProjectMcpConflict(options?.workingDirectory ?? process.cwd());
      if (conflict) {
        log.warn(
          { catId: this.catId, ...conflict },
          'Codex project MCP config requires direct stdio for this turn; migrate the named file to enable HTTP.',
        );
        mcpCallbackEnv = { ...mcpCallbackEnv, CAT_CAFE_MCP_TRANSPORT: 'stdio' };
      }
    }
    // The legacy exec carrier keeps its explicit stdio rollback. Managed app-server
    // sessions use private RPC headers; no MCP authentication is serialized in argv.
    const {
      args: catCafeMcpArgs,
      bearerEnv: mcpBearerEnv,
      declaredServerNames: requestedMcpServerNames,
      privateServers: privateMcpServers,
    } = native
      ? { args: [], bearerEnv: {}, declaredServerNames: [native.serverName], privateServers: undefined }
      : readOnly
        ? { args: [], bearerEnv: {}, declaredServerNames: [] as readonly string[], privateServers: undefined }
        : liveConfig
          ? {
              args: [],
              bearerEnv: {},
              privateServers: undefined,
              declaredServerNames: Object.keys(
                isCodexConfigObject(liveConfig.mcp_servers) ? liveConfig.mcp_servers : {},
              ),
            }
          : await buildCatCafeMcpArgs(
              mcpCallbackEnv,
              options?.workingDirectory,
              options?.frozenCodexMcpInput,
              watcherPanel ? toolExecutionPolicyAllowedToolNames(options?.toolExecutionPolicy) : undefined,
            );
    // Non-Git projects also need this startup flag for read-only turns.
    // The sandbox, approval policy, and capability restrictions remain separate.
    const gitRepoArgs = live || native || watcher ? [] : buildGitRepoArgs(options?.workingDirectory);
    // User-defined CLI args from the member editor (#567) — passed as-is, no implicit wrapping.
    // Each entry is split by whitespace (e.g. "--config model_reasoning_effort=\"low\"").
    // F203 Phase C / 砚砚 P1: strip reserved system config keys (developer_instructions,
    // carries L0) before dedup — otherwise dedup() would skip the system push and the
    // L0 would be silently overridden by any cliConfigArgs entry with the same key.
    const userConfigArgs = stripReservedCodexSystemConfigs(
      (readOnly || live || native || watcher || watcherPanel ? [] : (options?.cliConfigArgs ?? [])).flatMap((arg) =>
        arg.trim().split(/\s+/),
      ),
      this.catId as string,
    );
    // Collect user config keys across every accepted spelling so ordinary,
    // non-reserved user overrides retain the established precedence contract.
    const userConfigKeys = new Set<string>();
    const userFlagSet = new Set<string>();
    for (let i = 0; i < userConfigArgs.length; i++) {
      const parsed = parseCodexConfigArg(userConfigArgs, i);
      if (parsed) {
        const key = configKey(parsed.expression);
        if (key) userConfigKeys.add(key);
        i += parsed.tokenCount - 1;
      } else if (userConfigArgs[i].startsWith('-')) {
        userFlagSet.add(userConfigArgs[i]);
      }
    }
    // The catalog replaces CLI metadata wholesale: gate custom models and bind
    // its window and tool instructions to this invocation's resolved values.
    const modelCatalogArgs = buildCodexModelCatalogArgs(effectiveModel, {
      carrier: carrierMode,
      nativeContextWindowTokens: nativeWindowTokens,
      updatePlanEnabled: isCodexUpdatePlanEnabled(userConfigArgs),
    });
    const catalogRequested = carrierMode === 'exec_json' && isCodexCustomCatalogModel(effectiveModel);
    const catalogApplied = modelCatalogArgs.length > 0;
    const authMode =
      options?.codexAccountLaunch?.authMode ?? (nativeAuthentication ? 'auto' : getCodexAuthMode(options?.callbackEnv));
    const requestedServiceTier = resolveCodexSpeed({
      clientId: 'openai',
      authType: authMode === 'oauth' || authMode === 'api_key' ? authMode : undefined,
      model: effectiveModel,
      memberDefault: options?.requestedServiceTier,
    }).requested;
    const serviceTierWire = resolveCodexSpeedWire(requestedServiceTier);
    const serviceTierArgs =
      serviceTierWire.kind === 'inherit'
        ? []
        : ['--config', `service_tier="${serviceTierWire.kind === 'standard' ? 'default' : 'fast'}"`];
    const appServerServiceTier =
      serviceTierWire.kind === 'inherit' ? undefined : serviceTierWire.kind === 'standard' ? null : 'fast';

    // Codex CLI deprecated OPENAI_BASE_URL env var.
    // Configure a custom model provider via --config model_providers.*
    // Source: https://github.com/openai/codex codex-rs/core/src/model_provider_info.rs
    //   - env_key: env var name for the API key
    //   - base_url: API endpoint
    //   - wire_api: "responses" (HTTP, the only supported value)
    // Check both callbackEnv and accountEnv — after F171 env separation,
    // user-configured OPENAI_BASE_URL lives in accountEnv, not callbackEnv.
    const customBaseUrl =
      (options?.callbackEnv?.OPENAI_BASE_URL ??
        options?.callbackEnv?.OPENAI_API_BASE ??
        options?.accountEnv?.OPENAI_BASE_URL ??
        options?.accountEnv?.OPENAI_API_BASE) ||
      (authMode === 'api_key' ? CODEX_API_DEFAULT_BASE_URL : undefined);
    // F320 KD-3: an official key uses the same provider id as OAuth so either can resume the other's threads.
    const apiSharedConversations =
      !native && !nativeAuthentication && codexApiSharesConversationState(authMode, customBaseUrl);
    const customProvider = !!customBaseUrl && !apiSharedConversations;
    const customProviderArgs: string[] =
      customBaseUrl && customProvider ? buildCodexCustomProviderArgs(customBaseUrl, authMode) : [];
    // Default OAuth sessions to Codex's built-in OpenAI provider so upstream
    // transport selection and recovery behavior stay intact. Incident
    // 2026-07-01 required an HTTPS-only workaround for repeated websocket TLS
    // EOFs; retain that path behind CAT_CAFE_CODEX_OAUTH_TRANSPORT=https as a
    // hot-editable operational rollback. Keep name="OpenAI" because upstream
    // Codex gates remote compaction on provider identity. Never apply this to
    // custom/API-key providers.
    // F319: the upstream only declares the served model in the Responses API
    // object. The observation follows the wire, not Clowder AI's auth label:
    // OAuth uses the builtin provider, while explicit API mode uses its env_key
    // provider at the official endpoint. Both still need response-model observation.
    // Observation never bends the transport: on both carriers the
    // builtin websocket frames are traced through tungstenite and the HTTPS
    // stream through the SSE trace, so the launch is the pre-F319 launch plus
    // RUST_LOG; `off` drops the trace directives only. (Phase B.3 forced HTTPS
    // on app_server believing that binary emits no frames; Phase B.4 found the
    // frames were there all along, just ANSI-coloured — see
    // `codex-served-model.ts` extractTracePayload.) Only the websocket
    // `codex.response.metadata` frame carries the turn-state header.
    const servedModelObservation = launchPolicy.servedModelObservation;
    const observeServedModel =
      (!customBaseUrl || (authMode === 'api_key' && customBaseUrl === CODEX_API_DEFAULT_BASE_URL)) &&
      servedModelObservation === 'on';
    // The watcher always uses its HTTPS request boundary. Select the existing owned
    // provider before CLI startup: builtin IDs cannot be overridden, and Codex
    // validates each thread against the process-wide provider at turn/start.
    const oauthTransport = watcher ? 'https' : launchPolicy.oauthTransport;
    const builtinOpenaiProviderArgs: string[] =
      ((!nativeAuthentication && !customBaseUrl && authMode === 'oauth') || apiSharedConversations) &&
      oauthTransport === 'builtin'
        ? ['--config', 'model_provider="openai"']
        : [];
    const openaiHttpsProviderArgs: string[] =
      (((!nativeAuthentication || watcher) && !customBaseUrl && authMode === 'oauth') || apiSharedConversations) &&
      oauthTransport === 'https'
        ? [
            '--config',
            'model_provider="openai_https"',
            '--config',
            'model_providers.openai_https.name="OpenAI"',
            '--config',
            'model_providers.openai_https.wire_api="responses"',
            '--config',
            'model_providers.openai_https.requires_openai_auth=true',
            '--config',
            'model_providers.openai_https.supports_websockets=false',
          ]
        : [];
    const providerArgs = customProvider
      ? customProviderArgs
      : [
          ...builtinOpenaiProviderArgs,
          ...openaiHttpsProviderArgs,
          ...(apiSharedConversations ? codexApiSharedConversationArgs(oauthTransport) : []),
        ];

    // Codex CLI sends the model name verbatim to the API (model_info.slug).
    // model_provider="custom" only controls which provider entry (base_url, env_key) to use.
    // The model name is user-configured (no system-added prefix to strip).
    // Use --config model=... instead of --model to bypass the CLI's built-in metadata lookup
    // for custom providers (non-builtin models trigger a cosmetic warning via --model).
    const cliModel = effectiveModel;
    const modelArgs: string[] = !cliModel
      ? []
      : customProvider
        ? ['--config', `model=${toTomlString(cliModel)}`]
        : ['--model', cliModel];

    // F203 Phase C: compile per-cat L0 → OpenAI `developer` role args.
    // fail-closed (generator contract, mirrors the CLI-not-found path below).
    // The bounded observer owns a frozen role prompt and never consumes the work L0.
    // Long-task CLI guidance (exec_command / write_stdin / hold_ball) follows the
    // turn's effective shell, unified_exec, and cat-cafe-collab capabilities.
    const longTaskInstruction = buildCodexLongTaskInstruction(
      resolveCodexLongTaskCapabilities({
        restrictedMode: Boolean(readOnly || live || native || watcherPanel),
        userConfigArgs,
        requestedMcpServerNames,
        allowedToolNames: toolExecutionPolicyAllowedToolNames(options?.toolExecutionPolicy),
      }),
    );
    const l0Result = watcher
      ? { value: watcher.instructions }
      : await this.compileDeveloperInstructions(
          cliModel,
          native ? undefined : options?.callbackEnv?.CAT_CAFE_USER_ID,
          native ? native.kind : 'owner',
          options?.frozenL0Input,
          longTaskInstruction,
        );
    if (native) await native.assertCurrent();
    if ('error' in l0Result) {
      yield {
        type: 'error' as const,
        catId: this.catId,
        error: l0Result.error,
        metadata: l0Result.metadata,
        timestamp: Date.now(),
      };
      yield { type: 'done' as const, catId: this.catId, metadata: l0Result.metadata, timestamp: Date.now() };
      return;
    }
    let nativeEffectGuardArgs: string[];
    let verifiedNativeShellCommand: string | undefined;
    try {
      if (!native && this.nativeShellSafetyCheck) {
        verifiedNativeShellCommand = await verifyReviewedNativeShellCli(this.cliCommand);
      }
      nativeEffectGuardArgs =
        native || watcherPanel
          ? []
          : buildCodexNativeEffectGuardArgs({ nativeShellSafetyCheck: this.nativeShellSafetyCheck });
    } catch (error) {
      const metadata: MessageMetadata = {
        provider: 'openai',
        model: cliModel,
        ...(options?.executionAccount ? { executionAccount: options.executionAccount } : {}),
      };
      yield {
        type: 'error' as const,
        catId: this.catId,
        error: error instanceof Error ? error.message : String(error),
        metadata,
        timestamp: Date.now(),
      };
      yield { type: 'done' as const, catId: this.catId, metadata, timestamp: Date.now() };
      return;
    }
    const hasRuntimeInteractionSurface = Boolean(
      carrierMode === 'app_server' && options?.runtimeInteractionPort && options.auditContext,
    );
    const invocationApprovalSurface: CodexApprovalSurface = hasRuntimeInteractionSurface
      ? 'interactive'
      : this.approvalSurface;
    const developerInstructions =
      watcher?.instructions ?? appendCatCafeGithubWriteRouting(l0Result.value, invocationApprovalSurface);
    const explicitIdeate = options?.routeIntent?.intent === 'ideate' && options.routeIntent.explicit;
    const collaborationModeKind: 'plan' | 'default' | null = explicitIdeate
      ? 'plan'
      : options?.routeIntent && options.sessionId
        ? 'default'
        : null;
    const collaborationMode = collaborationModeKind
      ? {
          mode: collaborationModeKind,
          settings: {
            model: cliModel,
            ...(effortLevel ? { reasoning_effort: effortLevel } : {}),
            developer_instructions: developerInstructions,
          },
        }
      : undefined;
    const developerInstructionsArgs = ['--config', `developer_instructions=${toTomlString(developerInstructions)}`];
    const appsWriteApprovalArgs = readOnly || live || native || watcherPanel ? [] : [...CODEX_APPS_WRITE_APPROVAL_ARGS];
    const desktopIsolationArgs = [
      ...CODEX_DESKTOP_ISOLATION_ARGS,
      ...(readOnly || live || native || watcherPanel ? CODEX_RESTRICTED_APPS_ARGS : []),
    ];

    // resume 子命令不接受 --sandbox / --add-dir, but it does accept
    // sandbox_mode through --config. Replay the configured sandbox there so
    // resumed Codex turns cannot drift back to a CLI default sandbox on Windows.
    // --add-dir .git: 允许写入 .git/ 目录（index.lock、objects、refs），解锁 git commit
    // 注意：旧 session resume 时仍不会带 --add-dir。这是预期行为——新建会话
    // 才能获得额外目录授权。
    // Incident 2026-05-29 (cross-thread-context-contamination): prompt 正文经 stdin
    // 传入（见下方 cliOpts.stdinInput），绝不进 argv —— 否则 `ps -o command=` /
    // /proc/<pid>/cmdline 会把完整对话历史（含跨 thread/猫/用户内容）暴露给任何
    // 并发进程。'--' 结束选项解析，'-' 让 codex 从 stdin 读取 PROMPT。
    const promptArgs = ['--', '-'];
    const readOnlyArgs = readOnly
      ? ['--ignore-user-config', '--config', 'mcp_servers={}', '--config', 'apps._default.enabled=false']
      : [];

    // Dedup: skip system --config/--flag pairs that the user explicitly overrides (#567).
    const dedup = (src: string[]): string[] => {
      const out: string[] = [];
      for (let i = 0; i < src.length; i++) {
        if (src[i] === '--config' && i + 1 < src.length) {
          const key = src[i + 1].split('=')[0];
          if (userConfigKeys.has(key)) {
            i++;
            continue;
          }
        } else if (src[i].startsWith('-') && userFlagSet.has(src[i])) {
          if (i + 1 < src.length && !src[i + 1].startsWith('-')) i++;
          continue;
        }
        out.push(src[i]);
      }
      return out;
    };

    const args: string[] = options?.sessionId
      ? [
          'exec',
          'resume',
          options.sessionId,
          '--json',
          ...readOnlyArgs,
          ...dedup(modelArgs),
          ...dedup(reasoningArgs),
          ...dedup(contextWindowArgs),
          ...dedup(modelCatalogArgs),
          ...dedup(sandboxConfigArgs),
          ...dedup(approvalArgs),
          ...dedup(appsWriteApprovalArgs),
          ...dedup(developerInstructionsArgs),
          ...dedup(providerArgs),
          ...serviceTierArgs,
          ...userConfigArgs,
          ...desktopIsolationArgs,
          ...nativeEffectGuardArgs,
          ...gitRepoArgs,
          ...catCafeMcpArgs,
          ...imageArgs,
          ...(native?.args ?? []),
          ...promptArgs,
        ]
      : [
          'exec',
          '--json',
          ...readOnlyArgs,
          ...dedup(modelArgs),
          ...dedup(reasoningArgs),
          ...dedup(contextWindowArgs),
          ...dedup(modelCatalogArgs),
          ...['--sandbox', sandboxMode],
          ...(readOnly || native ? [] : ['--add-dir', '.git']),
          ...dedup(approvalArgs),
          ...dedup(appsWriteApprovalArgs),
          ...dedup(developerInstructionsArgs),
          ...dedup(providerArgs),
          ...serviceTierArgs,
          ...userConfigArgs,
          ...desktopIsolationArgs,
          ...nativeEffectGuardArgs,
          ...gitRepoArgs,
          ...catCafeMcpArgs,
          ...imageArgs,
          ...(native?.args ?? []),
          ...promptArgs,
        ];
    const privateMcpRpc =
      carrierMode === 'app_server' && (watcherPanel || mcpCallbackEnv?.CAT_CAFE_MCP_TRANSPORT === 'shared');
    const appServerArgs =
      carrierMode === 'app_server'
        ? buildCodexAppServerArgs([
            ...readOnlyArgs,
            ...(live ? CODEX_LIVE_POLICY_ARGS : []),
            ...(watcher || watcherPanel ? codexWatcherPolicyArgs(Boolean(watcher)) : []),
            ...dedup(modelArgs),
            ...dedup(reasoningArgs),
            ...dedup(contextWindowArgs),
            ...dedup(modelCatalogArgs),
            ...dedup(appsWriteApprovalArgs),
            ...dedup(providerArgs),
            ...userConfigArgs,
            ...desktopIsolationArgs,
            ...buildCodexRealtimeFeatureArgs(this.nativeRealtimeCompanionEnabled || Boolean(options?.liveCompanion)),
            ...nativeEffectGuardArgs,
            ...(usePooledAppServer ? [] : privateMcpRpc ? withoutCodexMcpAssignments(catCafeMcpArgs) : catCafeMcpArgs),
          ])
        : [];
    const appServerThreadConfig =
      carrierMode === 'app_server'
        ? mergeCodexConfig(
            liveConfig ??
              (watcherPanel
                ? codexConfigObjectFromArgs(catCafeMcpArgs)
                : privateMcpRpc
                  ? await codexNativeMcpThreadConfig(catCafeMcpArgs, mcpCallbackEnv!, privateMcpServers)
                  : usePooledAppServer
                    ? codexConfigObjectFromArgs(catCafeMcpArgs)
                    : {}),
            codexConfigObjectFromArgs(desktopIsolationArgs),
          )
        : undefined;
    // What the carrier actually registers: a shared browser renamed in the thread config, not its stub.
    const declaredMcpServerNames =
      requestedMcpServerNames && appServerThreadConfig
        ? codexDeclaredServerNames(requestedMcpServerNames, appServerThreadConfig)
        : requestedMcpServerNames;

    const metadata: MessageMetadata = {
      provider: 'openai',
      model: cliModel,
      ...(options?.executionAccount ? { executionAccount: options.executionAccount } : {}),
    };
    let invocationBillingObserved = false;
    const auditContext = options?.auditContext;
    const recentStreamErrors: string[] = [];
    const errorEvidence = new CodexErrorEvidence();
    let startupRecovery: import('@cat-cafe/shared').CodexStartupRecovery | undefined;
    let capacityRecoveryBlocked: CodexAppServerRecoveryBlockedEvent | null = null;
    let activeWriterWaitNoticeEmitted = false;
    let providerRecovery: CodexProviderRecoveryTracker | null = null;

    try {
      // Ordinary OAuth keeps the host HOME for tools; CODEX_HOME owns login.
      // Managed OAuth additionally forces the private file credential store.
      // API Key mode must AVOID real HOME — stale OAuth token refresh will fail
      // and abort the CLI before it reaches the custom provider config.
      const accountLaunch =
        options?.codexAccountLaunch ??
        resolveCodexAccountLaunch(
          { id: 'codex', authType: authMode === 'api_key' ? 'api_key' : 'oauth', envVars: options?.accountEnv },
          { cwd: options?.workingDirectory, authMode },
        );
      if (codexUsesSharedState(accountLaunch))
        assertCodexSharedStateRoots(accountLaunch.accountOwnerRoot, { launch: accountLaunch });
      const apiSharedRoots = apiSharedConversations
        ? resolveCodexSharedStateRoots(accountLaunch.accountOwnerRoot)
        : undefined;
      if (!native) {
        const managedArgs = [
          ...codexManagedLaunchArgs(accountLaunch, userConfigArgs),
          ...(apiSharedRoots ? codexSqliteHomeArgs(apiSharedRoots.sqliteHome) : []),
        ];
        const promptSeparator = args.indexOf('--');
        args.splice(promptSeparator < 0 ? args.length : promptSeparator, 0, ...managedArgs);
        appServerArgs.push(...managedArgs);
      }
      if (accountLaunch.managed) await assertCodexManagedPlatformSupport(accountLaunch.credentialHome, this.cliCommand);
      const apiExecutionHome =
        !native && authMode === 'api_key' && customBaseUrl
          ? resolveCodexApiExecutionHome(accountLaunch, customBaseUrl, options?.workingDirectory ?? process.cwd(), {
              ...process.env,
              ...options?.accountEnv,
            })
          : undefined;
      const rawEnv = {
        ...(options?.callbackEnv ?? {}),
      };
      const selectedApiEnv = { ...rawEnv, ...(native ? {} : options?.accountEnv) };
      if (live) {
        delete rawEnv.CAT_CAFE_INVOCATION_ID;
        delete rawEnv.CAT_CAFE_CALLBACK_TOKEN;
        delete rawEnv.CAT_CAFE_AGENT_KEY_SECRET;
      }
      // Strip deprecated OPENAI_BASE_URL — now handled via --config model_providers
      if (customBaseUrl) {
        delete rawEnv.OPENAI_BASE_URL;
        delete rawEnv.OPENAI_API_BASE;
        delete selectedApiEnv.OPENAI_BASE_URL;
        delete selectedApiEnv.OPENAI_API_BASE;
        // F325: the endpoint now travels as --config; the egress meter still reads it from here.
        rawEnv[MODEL_ENDPOINT_ENV] = customBaseUrl;
      }
      // For API Key mode: use temp HOME to prevent OAuth token refresh interference.
      // On Windows, Rust/codex uses USERPROFILE (not HOME) for config directory.
      if (!native && apiExecutionHome) {
        rawEnv.HOME = dirname(apiExecutionHome);
        if (process.platform === 'win32') rawEnv.USERPROFILE = rawEnv.HOME;
      } else if (!native && !accountLaunch.managed && authMode === 'api_key' && customBaseUrl) {
        const isolatedHome = this.getApiKeyIsolationHome();
        rawEnv.HOME = isolatedHome;
        if (process.platform === 'win32') {
          rawEnv.USERPROFILE = isolatedHome;
        }
      }
      const homeIsolated = !!native || (authMode === 'api_key' && !!customBaseUrl);
      let codexEnv = native
        ? { ...native.env }
        : withVerdictGhGuardEnv(nativeAuthentication ? rawEnv : applyAuthMode(rawEnv, authMode));

      // Diagnostic logging: critical env state for debugging CLI startup failures
      log.info(
        {
          catId: this.catId,
          authMode,
          homeIsolated,
          isolatedHome: native?.env.HOME ?? (homeIsolated ? rawEnv.HOME : undefined),
          customBaseUrl: customBaseUrl ? redactUrlForLog(customBaseUrl) : null,
          sandboxMode,
          hasOpenaiKey: !!codexEnv.OPENAI_API_KEY,
          hasOpenaiKeyAfterAuth: codexEnv.OPENAI_API_KEY !== null && codexEnv.OPENAI_API_KEY !== undefined,
          // F319 AC-B6: why served-model observation is (not) on, readable from the log.
          servedModelObservation: observeServedModel ? 'on' : customBaseUrl ? 'off:custom_base_url' : 'off:env',
          oauthTransport,
          envKeysCallbackEnv: Object.keys(options?.callbackEnv ?? {}),
          envKeysAccountEnv: Object.keys(options?.accountEnv ?? {}),
          cwd: options?.workingDirectory ?? null,
          platform: process.platform,
        },
        '[codex-diag] Auth + env setup',
      );

      // F171: Account env vars applied LAST — user overrides provider-injected values.
      // Strip OPENAI_BASE_URL/OPENAI_API_BASE if already consumed via --config model_providers
      // to prevent the deprecated env var from conflicting with the CLI config.
      if (!native && options?.accountEnv) {
        for (const [k, v] of Object.entries(options.accountEnv)) {
          if (customBaseUrl && (k === 'OPENAI_BASE_URL' || k === 'OPENAI_API_BASE')) continue;
          codexEnv[k] = v;
        }
      }

      // #1074: Inject bearer token env vars extracted from streamableHttp headers.
      // Codex CLI reads bearer_token_env_var from process env at connect time.
      for (const [k, v] of Object.entries(mcpBearerEnv)) {
        codexEnv[k] = v;
      }
      if (readOnly) codexEnv.CAT_CAFE_READONLY = 'true';
      // F319: the SSE trace dump is the only stock-binary channel for response.model.
      const servedModelTracker = observeServedModel ? createCodexServedModelTracker() : undefined;
      // F319 Phase B: app-server hosts report through the shared registry; only an
      // observation made after this invocation started may be attributed to it.
      const servedModelObservationSince = Date.now();
      if (servedModelTracker) codexEnv.RUST_LOG = mergeRustLogDirective(codexEnv.RUST_LOG ?? undefined);

      // All account/MCP/argv overlays are now composed. This is the final auth boundary.
      if (apiExecutionHome) {
        codexEnv.HOME = dirname(apiExecutionHome);
        if (process.platform === 'win32') codexEnv.USERPROFILE = codexEnv.HOME;
      }
      const finalAccountEnv = native
        ? { ...codexEnv }
        : finalizeCodexAccountEnvironment(accountLaunch, {
            env: codexEnv,
            selectedApiEnv,
            memberConfigArgs: userConfigArgs,
            args: carrierMode === 'app_server' ? appServerArgs : args,
            ...(carrierMode === 'app_server' && appServerThreadConfig ? { rpcConfig: appServerThreadConfig } : {}),
            cwd: options?.workingDirectory ?? process.cwd(),
            ...(homeIsolated
              ? { executionHome: apiExecutionHome ?? rawEnv.CODEX_HOME ?? `${rawEnv.HOME}/.codex` }
              : {}),
            ...(apiSharedRoots ? { sharedConversationRoots: apiSharedRoots } : {}),
          });
      codexEnv = { ...finalAccountEnv };
      if (finalAccountEnv.CODEX_HOME)
        metadata.usage = {
          ...metadata.usage,
          codexHomeRef: createHash('sha256').update(finalAccountEnv.CODEX_HOME).digest('hex'),
        };
      if (!native && !readOnly && !live && privateMcpRpc) {
        Object.assign(codexEnv, codexLoopbackProxyEnvironment(codexEnv));
      }
      // The watcher has its own local model request boundary; its upstream retains the same proxy policy.
      if (watcher) Object.assign(codexEnv, codexLoopbackProxyEnvironment(codexEnv));
      if (!native && authMode === 'api_key') prepareCodexApiHome(finalAccountEnv.CODEX_HOME, apiSharedRoots?.stateRoot);

      // Freeze only after account and local-connection policy. All carriers consume
      // this snapshot without inheriting keys that the finalizer removed.
      codexEnv = await prepareCodexEnvironment(codexEnv, {
        workingDirectory: options?.workingDirectory,
        inheritParentEnv: !native,
        bindExecutionOwner: true,
      });

      const semanticCompletionController = new AbortController();

      const codexCommand = verifiedNativeShellCommand ?? resolveCliCommand(this.cliCommand);
      if (!codexCommand) {
        const knownCommand = isKnownCliCommand(this.cliCommand);
        const publicLabel = knownCommand ? this.cliCommand : 'Codex CLI';
        yield {
          type: 'error' as const,
          catId: this.catId,
          error: knownCommand ? formatCliNotFoundError(this.cliCommand) : formatCustomCliNotFoundError(publicLabel),
          metadata: {
            ...metadata,
            cliDiagnostics: buildCliNotFoundDiagnostic(
              this.cliCommand,
              process.platform,
              knownCommand ? undefined : publicLabel,
            ),
          },
          timestamp: Date.now(),
        };
        yield { type: 'done' as const, catId: this.catId, metadata, timestamp: Date.now() };
        return;
      }

      // Diagnostic: log full invocation params at info level for troubleshooting
      log.info(
        {
          catId: this.catId,
          command: codexCommand,
          model: cliModel,
          originalModel: effectiveModel,
          customBaseUrl: customBaseUrl ? redactUrlForLog(customBaseUrl) : null,
          sessionId: options?.sessionId ?? null,
          invocationId: options?.invocationId ?? null,
          cwd: options?.workingDirectory ?? null,
          authMode,
          argCount: args.length,
          // Applied records argv selection; native usage remains the readback evidence.
          modelCatalog: catalogApplied ? 'applied' : catalogRequested ? 'fallback' : 'not_applicable',
          requestedContextWindow: contextWindow ?? null,
          catalogContextWindow: catalogApplied && nativeWindowTokens != null ? nativeWindowTokens : null,
          // Log flag names + --config keys (no values) for debugging
          cliFlags: args.filter((a) => a.startsWith('-')),
          cliConfigKeys: args.map((a, i) => (args[i - 1] === '--config' ? a.split('=')[0] : null)).filter(Boolean),
        },
        '[codex-diag] Invoking Codex CLI',
      );

      const cliOpts = {
        command: codexCommand,
        args,
        // Incident 2026-05-29 (cross-thread-context-contamination): prompt 正文经 stdin
        // 传入，不进 argv —— 防 `ps -o command=` / /proc/<pid>/cmdline 跨进程泄露。
        // F296 B4a: stdinInput is injected at the spawn site so a preflight-mode
        // invocation can never reach a CLI spawn with empty or premature bytes.
        ...(options?.workingDirectory ? { cwd: options.workingDirectory } : {}),
        env: codexEnv,
        inheritParentEnv: false,
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(options?.invocationId ? { invocationId: options.invocationId } : {}),
        ...(options?.cliSessionId ? { cliSessionId: options.cliSessionId } : {}),
        ...(options?.invocationId && this.rawArchive.getPath
          ? { rawArchivePath: this.rawArchive.getPath(options.invocationId) }
          : {}),
        ...(options?.livenessProbe
          ? {
              livenessProbe: {
                ...options.livenessProbe,
                // Codex's launcher and CLI both treat SIGINT as cooperative cancellation.
                // Keep this provider-scoped: other CLIs retain terminate-first semantics.
                stallTerminationMode: 'interrupt-first' as const,
              },
            }
          : {}),
        ...(options?.parentSpan ? { parentSpan: options.parentSpan } : {}),
        semanticCompletionSignal: semanticCompletionController.signal,
        ...(servedModelTracker ? { onStderrLine: servedModelTracker.onStderrLine } : {}),
      };
      const useAppServer = carrierMode === 'app_server';
      const schemaDeliveryProfile =
        readOnly || native ? ('readonly' as const) : live ? ('desktop' as const) : ('full' as const);
      const schemaDeliveryProfileId = native
        ? `plugin-native:${native.kind}`
        : live
          ? 'desktop:live-companion'
          : schemaDeliveryProfile;
      const schemaDelivery = await resolveMcpSchemaDeliveryForProviderLaunch({
        repoRoot: findMonorepoRoot(dirname(fileURLToPath(import.meta.url))),
        command: codexCommand,
        provider: 'openai',
        carrier: useAppServer ? 'app_server' : 'exec_json',
        modelFamily: resolveCodexSchemaModelFamily(cliModel),
        profileClass: schemaDeliveryProfile,
        profileId: schemaDeliveryProfileId,
        config: createMcpSchemaDeliveryLaunchConfig({
          declaredServerNames: declaredMcpServerNames ?? [],
          profileId: schemaDeliveryProfileId,
          hostSurface: resolveMcpSchemaDeliveryDiscoverySurface({
            provider: 'openai',
            carrier: useAppServer ? 'app_server' : 'exec_json',
          }),
        }),
        onHealthEvent: (event) => log.warn({ event }, 'F153 MCP schema delivery capability unknown'),
      });
      const prepareProviderRequest = (
        body: string,
        carrier: 'exec_json' | 'app_server',
        boundaryReason?: PreparedProviderRequestV1['boundaryReason'],
      ): PreparedProviderRequestV1 =>
        Object.freeze({
          v: 1,
          ...(boundaryReason ? { boundaryReason } : {}),
          message: Object.freeze({ body }),
          nativeInstructions: Object.freeze([
            Object.freeze({
              body: developerInstructions,
              injectionDecision: watcher
                ? 'watcher_native_base_instructions'
                : 'native_l0_compiled_with_signature_boundary',
            }),
          ]),
          runtime: Object.freeze({
            provider: 'openai',
            carrier,
            ...(cliModel ? { model: cliModel } : {}),
            protocol: carrier === 'app_server' ? 'json_rpc' : 'exec_json',
            reasoningEffort: effortLevel || undefined,
            ...(requestedServiceTier ? { serviceTier: requestedServiceTier } : {}),
            ...(contextWindow ? { contextWindowTokens: contextWindow } : {}),
            ...(readOnly ? { toolExecutionPolicy: 'read_only' as const } : {}),
          }),
          tools: Object.freeze({
            finalSurface: readOnly
              ? ('exact' as const)
              : declaredMcpServerNames
                ? ('declared_only' as const)
                : ('unknown' as const),
            ...(declaredMcpServerNames ? { declaredServerNames: Object.freeze(declaredMcpServerNames) } : {}),
            ...(readOnly || native ? { catCafeSchemas: Object.freeze([]) } : {}),
            schemaDelivery: Object.freeze(schemaDelivery),
          }),
          providerNativeVisibility: 'unknown' as const,
        });
      const prepareRecoveryRequest = (recoveryInstruction: string): PreparedProviderRequestV1 => {
        const prepared = prepareProviderRequest('', 'app_server', 'provider_capacity_recovery');
        return Object.freeze({
          ...prepared,
          message: Object.freeze({ body: '', sourceRefs: Object.freeze([]) }),
          nativeInstructions: Object.freeze([
            Object.freeze({
              body: recoveryInstruction,
              injectionDecision: 'app_server_capacity_recovery_context',
              sourceRefs: Object.freeze([
                Object.freeze({
                  owner: 'runtime_context' as const,
                  ref: `capacity-recovery:${options?.invocationId ?? 'unbound'}`,
                }),
              ]),
            }),
          ]),
        });
      };
      const appServerEnv = usePooledAppServer ? withoutSessionScopedHostEnv(codexEnv) : codexEnv;
      let pooledSessionInUse = false;
      let forceDirectAppServer = false;
      const createDirectSession = (sessionOptions: AgentCarrierSessionOptions): Promise<AgentCarrierSession> =>
        createDirectAgentCarrierSession(
          { ...sessionOptions, env: codexEnv },
          {
            ...(auditContext?.executionId
              ? {
                  executionOwner: {
                    executionId: auditContext.executionId,
                    invocationId: auditContext.invocationId,
                    threadId: auditContext.threadId,
                    userId: auditContext.userId,
                    catId: auditContext.catId,
                  },
                }
              : {}),
          },
        );
      const createPooledSession = async (sessionOptions: AgentCarrierSessionOptions): Promise<AgentCarrierSession> => {
        if (forceDirectAppServer) {
          return createDirectSession(sessionOptions);
        }
        if (!appServerHostPool) {
          return createDirectSession(sessionOptions);
        }
        const wire = await appServerHostPool.createSession({
          ...sessionOptions,
          // The protocol client owns cooperative cancellation. The pool only
          // observes the signal to reap a lease if that cleanup path is abandoned.
          ...(options?.signal ? { signal: options.signal } : {}),
        });
        pooledCredentialEnv = resolvePooledCredentialForLease({
          current: pooledCredentialEnv,
          sessionId: sessionOptions.sessionId,
          reusedSessionHost: wire.reusedSessionHost,
          namespace: credentialNamespace,
          callbackEnv: options?.callbackEnv,
          config: appServerThreadConfig ?? {},
        });
        if (callbackHasInvocationCredentials && !pooledCredentialEnv) {
          await wire.close().catch(() => {});
          forceDirectAppServer = true;
          removeCredentialFileFromMcpConfig(appServerThreadConfig ?? {});
          return createDirectSession(sessionOptions);
        }
        const credentialPublished =
          !pooledCredentialEnv ||
          (await writeSessionCredentialFile(options?.callbackEnv, pooledCredentialEnv.path, options?.signal));
        if (!credentialPublished || options?.signal?.aborted) {
          await wire.close().catch(() => {});
          if (
            options?.signal?.aborted &&
            credentialPublished &&
            pooledCredentialEnv &&
            (!sessionOptions.sessionId || wire.reusedSessionHost === false)
          )
            await rm(pooledCredentialEnv.path, { force: true });
          options?.signal?.throwIfAborted();
          forceDirectAppServer = true;
          removeCredentialFileFromMcpConfig(appServerThreadConfig ?? {});
          return createDirectSession(sessionOptions);
        }
        pooledSessionInUse = true;
        return bindCodexAppServerControlOptions(appServerHostPool, wire, sessionOptions);
      };
      // These envelopes belong to this authenticated Host invocation's durable native archive.
      // A containing chat message or a file found in the shared session is not image provenance.
      const imageEnvelopes: unknown[] = [];
      const imageSource: CodexNativeImageSource | undefined =
        useAppServer && auditContext && auditContext.invocationId === options?.invocationId
          ? { invocationId: auditContext.invocationId, envelopes: imageEnvelopes }
          : undefined;
      const passiveQuotaLaunch =
        !native && useAppServer
          ? prepareCodexPassiveQuotaContext({
              accountLaunch,
              executionAccount: options?.executionAccount,
              authMode,
              customBaseUrl,
              customProvider,
              env: codexEnv,
              args: appServerArgs,
              rpcConfig: appServerThreadConfig,
              cwd: options?.workingDirectory ?? process.cwd(),
            })
          : null;
      const passiveQuotaTracker =
        passiveQuotaLaunch && finalAccountEnv.CODEX_HOME
          ? createCodexPassiveQuotaTurnTracker({
              context: passiveQuotaLaunch,
              sessionsRoot: join(finalAccountEnv.CODEX_HOME, 'sessions'),
              measureRolloutSize: measureCodexSessionRolloutSize,
            })
          : null;
      const events = useAppServer
        ? runCodexAppServerWithRecovery({
            ...(this.appServerStartupRecovery ? { startupRecovery: this.appServerStartupRecovery } : {}),
            sessionFactory: async (sessionOptions) => {
              if ((live || isInvocationBoundMcpLaunch(options?.callbackEnv)) && sessionOptions.sessionId)
                await appServerHostPool?.retireIdleOwnerForDirectSession(
                  sessionOptions.sessionId,
                  sessionOptions.signal,
                );
              const factory =
                options?.agentCarrierSessionFactory ??
                (usePooledAppServer && appServerHostPool ? createPooledSession : createDirectSession);
              return bindCodexAccountConfiguration(await factory(sessionOptions), sessionOptions);
            },
            sessionOptions: {
              ...(options?.executionAccount ? { executionAccount: options.executionAccount } : {}),
              command: codexCommand,
              args: appServerArgs,
              ...(options?.workingDirectory ? { cwd: options.workingDirectory } : {}),
              env: appServerEnv,
              inheritParentEnv: false,
              ...(options?.signal ? { signal: options.signal } : {}),
              invocationId: options?.invocationId ?? `codex-app-server-${Date.now()}`,
              ...(options?.sessionId ? { sessionId: options.sessionId } : {}),
            },
            runInput: {
              ...(watcherPanel ? { strictMcpConfig: true } : {}),
              ...(watcher ? { boundedWatcher: watcher, outputSchema: watcher.outputSchema } : {}),
              ...(options?.requireExactResume ? { requireExactResume: true } : {}),
              ...(options?.liveCompanion ? { live: options.liveCompanion } : {}),
              prompt: effectivePromptSource,
              thread: options?.sessionId
                ? { kind: 'resume' as const, threadId: options.sessionId }
                : { kind: 'start' as const },
              ...(!customProvider && cliModel ? { model: cliModel } : {}),
              ...(options?.workingDirectory ? { cwd: options.workingDirectory } : {}),
              sandbox: sandboxMode,
              approvalPolicy,
              // Permission prompts are provider review work, not raw operator decisions.
              // Keep this independent from runtimeInteraction: the latter carries
              // genuine question/elicitation requests, while auto_review applies
              // the upstream risk framework to command and file approvals.
              approvalsReviewer: 'auto_review' as const,
              developerInstructions,
              ...(requiredTools.length > 0 ? { requiredTools } : {}),
              ...(collaborationMode ? { collaborationMode } : {}),
              ...(appServerThreadConfig ? { config: appServerThreadConfig } : {}),
              ...(appServerServiceTier !== undefined ? { serviceTier: appServerServiceTier } : {}),
              imagePaths,
              prepareRequest: (body, boundaryReason) => prepareProviderRequest(body, 'app_server', boundaryReason),
              prepareRecoveryRequest,
              ...(!live && !readOnly && !native && options?.recoveryAnchor
                ? {
                    prepareCompactionRequest: () => {
                      const activeWork = codexActiveWorkContext(options.recoveryAnchor);
                      if (!activeWork) return undefined;
                      return Object.freeze({
                        ...prepareProviderRequest(
                          CODEX_COMPACTION_CONTINUATION_TRIGGER,
                          'app_server',
                          'provider_continuation',
                        ),
                        message: Object.freeze({
                          body: CODEX_COMPACTION_CONTINUATION_TRIGGER,
                          sourceRefs: Object.freeze([]),
                          injectionDecision: CODEX_ACTIVE_WORK_CONTEXT_DECISION,
                        }),
                        nativeInstructions: Object.freeze([activeWork]),
                      });
                    },
                  }
                : {}),
              prepareLiveRequest: (input) => {
                const sourceRefs = Object.freeze(
                  (input.kind === 'context' ? (input.sourceRefs ?? []) : [input.sourceRef]).map((ref) => ({
                    owner: input.kind === 'text' ? ('message' as const) : ('runtime_context' as const),
                    ref,
                  })),
                );
                return Object.freeze({
                  ...prepareProviderRequest(input.kind === 'text' ? input.text : LIVE_CONTEXT_TRIGGER, 'app_server'),
                  message: Object.freeze({
                    body: input.kind === 'text' ? input.text : LIVE_CONTEXT_TRIGGER,
                    injectionDecision:
                      input.kind === 'text' ? 'app_server_live_typed_input' : 'app_server_live_context_input',
                    sourceRefs: input.kind === 'text' ? sourceRefs : Object.freeze([]),
                  }),
                  nativeInstructions:
                    input.kind !== 'text'
                      ? Object.freeze([
                          {
                            body: input.text,
                            sourceRefs,
                            injectionDecision: 'app_server_live_context',
                          },
                        ])
                      : Object.freeze([]),
                });
              },
              ...(options?.beforeProviderLaunch ? { beforeProviderLaunch: options.beforeProviderLaunch } : {}),
              ...(options?.onLiveInputOutcome ? { onLiveInputOutcome: options.onLiveInputOutcome } : {}),
              ...(auditContext
                ? {
                    runtimeInteraction: {
                      owner: {
                        userId: auditContext.userId,
                        threadId: auditContext.threadId,
                        catId: auditContext.catId,
                        invocationId: auditContext.invocationId,
                      },
                      port: options?.runtimeInteractionPort ?? {
                        request: async () => {
                          throw confirmationUnavailableError();
                        },
                      },
                      ...(options?.resolveEntrustedWorkTaskRef
                        ? { resolveEntrustedWorkTaskRef: options.resolveEntrustedWorkTaskRef }
                        : {}),
                      declaredMcpServerNames: Object.freeze(declaredMcpServerNames ?? []),
                    },
                  }
                : {}),
              ...(options?.activeRunDispatch ? { activeRunDispatch: options.activeRunDispatch } : {}),
              ...(options?.signal ? { signal: options.signal } : {}),
              // F117 KD-22: no idle interrupt of its own — the member's one timeout is its
              // invocation's, and it stops the turn through the signal above.
              interruptGraceMs: KILL_GRACE_MS,
            },
            retryBudget: options?.liveCompanion || watcher ? 0 : 1,
            ...(options?.liveCompanion || watcher ? { modelCapacityRetryDelaysMs: [] } : {}),
            ...(options?.recoveryAnchor ? { recoveryAnchor: options.recoveryAnchor } : {}),
            clientDeps: {
              ...(passiveQuotaTracker ? passiveQuotaTracker.appServerClientHooks : {}),
              onUnsupportedNotification: ({ method }) => {
                log.warn(
                  {
                    catId: this.catId,
                    invocationId: auditContext?.invocationId ?? options?.invocationId,
                    method,
                  },
                  '[F306] unsupported Codex app-server notification skipped',
                );
              },
              ...(auditContext
                ? {
                    onLifecycle: (lifecycle: CodexAppServerLifecycleSnapshot) => {
                      recordCodexAppServerLifecycle({
                        threadId: auditContext.threadId,
                        catId: auditContext.catId,
                        invocationId: auditContext.executionId ?? auditContext.invocationId,
                        childInvocationId: auditContext.invocationId,
                        lifecycle,
                      });
                    },
                    onEnvelope: async (direction: 'inbound' | 'outbound', envelope: Record<string, unknown>) => {
                      try {
                        await this.rawArchive.append(auditContext.invocationId, {
                          transport: 'codex_app_server',
                          direction,
                          envelope: sanitizeRawEvent(envelope),
                        });
                        if (imageSource) {
                          const origin = codexImageOriginEnvelope(direction, envelope);
                          if (origin) imageEnvelopes.push(origin);
                        }
                      } catch (err) {
                        log.warn(
                          { err, invocationId: auditContext.invocationId },
                          '[audit] Codex app-server envelope archive write failed',
                        );
                      }
                    },
                  }
                : {}),
            },
          })
        : (() => {
            if (execStdinInput === undefined) {
              throw new Error('codex_continuity_preflight_requires_app_server');
            }
            const serviceSpawnFn = this.spawnFn;
            return (async function* () {
              const preparedRequest = prepareProviderRequest(execStdinInput, 'exec_json');
              await options?.beforeProviderLaunch?.(preparedRequest);
              if (native) await native.assertCurrent();
              if (!('body' in preparedRequest.message)) throw new Error('codex_prepared_message_not_exact');
              const spawnOpts = { ...cliOpts, stdinInput: preparedRequest.message.body };
              const spawned = options?.spawnCliOverride
                ? options.spawnCliOverride(spawnOpts)
                : spawnCli(spawnOpts, serviceSpawnFn ? { spawnFn: serviceSpawnFn } : undefined);
              yield* spawned;
            })();
          })();

      // F212 Phase H: item-tracking boolean deleted (see delete-block comment above).
      // cli-spawn / tmux-agent-spawner decide via `finalSemanticDone` (see delete-block
      // definition) — chronological last terminal decides, not just "any completion
      // ever fired". Provider-side "did any substantive event pass through"
      // bookkeeping is duplicate + drift-prone. Codex 0.98+ recovery quirks
      // (compaction retry, turn.failed then new turn.started + turn.completed)
      // are handled canonically at spawn layer via localFinalTerminal tracking.
      const catConfig = catRegistry.tryGet(this.catId as string)?.config;
      const nickname = catConfig?.nickname?.trim();
      const displayName = catConfig?.displayName?.trim();
      const signatureIdentity = nickname || displayName;
      const signatureModel = effectiveModel.trim();
      const signatureIdentityAliases = [...new Set([nickname, displayName])].filter((identity): identity is string =>
        Boolean(identity && identity !== signatureIdentity),
      );
      const codexStreamState: CodexStreamState = {
        hadPriorTextTurn: false,
        ...(signatureIdentity
          ? {
              signatureIdentity,
              ...(signatureIdentityAliases.length > 0 ? { signatureIdentityAliases } : {}),
              ...(signatureModel ? { canonicalSignature: `[${signatureIdentity}/${signatureModel}🐾]` } : {}),
            }
          : {}),
      };
      for await (const event of events) {
        if ((event as { type?: string })?.type === 'app_server.startup_recovery') {
          startupRecovery = (event as import('./codex-startup-recovery.js').CodexStartupRecoveryEvent).startupRecovery;
          yield {
            type: 'system_info',
            catId: this.catId,
            content: JSON.stringify({ type: 'codex_startup_recovery', startupRecovery }),
            extra: { startupRecovery },
            metadata,
            timestamp: startupRecovery.updatedAt,
          };
          continue;
        }
        if (useAppServer) errorEvidence.observe(event);
        if (pooledSessionInUse && pooledCredentialEnv && isCodexThreadStartedEvent(event)) {
          bindSessionCredentialFile(credentialNamespace, event.thread_id, pooledCredentialEnv.path);
        }
        if (isCodexAppServerLifecycleEvent(event)) {
          yield {
            // Internal carrier state must stay on the status channel. system_info
            // is fail-open/user-visible in older browser bundles, so a runtime
            // restart could otherwise render raw lifecycle JSON in every live thread.
            type: 'status' as const,
            catId: this.catId,
            content: APP_SERVER_LIFECYCLE_STATUS[event.lifecycle.stage],
            metadata: {
              ...metadata,
              diagnostics: {
                appServerLifecycle: event.lifecycle,
              },
            },
            timestamp: event.lifecycle.lastActivityAt,
          };
          continue;
        }
        if (isCodexAppServerContextCompactionEvent(event)) {
          // F296 B4b: hand the wire-minted event to the invocation so the epoch
          // owner advances. Kept on the status channel — this is carrier state,
          // not something a user should see as a bubble.
          yield {
            type: 'status' as const,
            catId: this.catId,
            content: 'thinking',
            metadata,
            contextCompaction: {
              eventSource: 'codex_app_server_context_compaction' as const,
              event: event.observation,
            },
            timestamp: Date.now(),
          };
          continue;
        }
        if (isCodexAppServerRecoveryEvent(event)) {
          yield {
            type: 'status' as const,
            catId: this.catId,
            content: 'thinking',
            metadata: {
              ...metadata,
              diagnostics: {
                appServerRecovery: event,
              },
            },
            timestamp: Date.now(),
          };
          if (!activeWriterWaitNoticeEmitted) {
            const waitSignal = buildCodexActiveWriterWaitSignal({ catId: this.catId, metadata, event });
            if (waitSignal) {
              activeWriterWaitNoticeEmitted = true;
              yield waitSignal;
            }
          }
          continue;
        }
        if (isCodexAppServerRecoveryBlockedEvent(event)) {
          capacityRecoveryBlocked = event;
          yield buildCodexCapacityRecoveryCardMessage({
            catId: this.catId,
            metadata,
            event,
          });
          continue;
        }
        collectCodexStreamError(event, recentStreamErrors);
        const reconnectNotice = parseCodexReconnectNotice(event);
        if (reconnectNotice) {
          providerRecovery ??= { attempts: [] };
          providerRecovery.attempts.push(reconnectNotice.message);
          if (reconnectNotice.attempt !== undefined) providerRecovery.lastAttempt = reconnectNotice.attempt;
        }

        if (auditContext && !useAppServer) {
          this.rawArchive.append(auditContext.invocationId, sanitizeRawEvent(event)).catch((err) => {
            log.warn(
              {
                threadId: auditContext.threadId,
                invocationId: auditContext.invocationId,
                err,
              },
              '[audit] Codex raw event archive write failed',
            );
          });
        }

        if (isCliTimeout(event)) {
          if (providerRecovery) {
            yield {
              ...buildCodexProviderRecoveryTransition(
                this.catId,
                options?.invocationId,
                'failed',
                providerRecovery,
                'cli_timeout',
              ),
              metadata,
            };
            providerRecovery = null;
          }
          // F118 AC-C3: Forward timeout diagnostics as system_info before error
          yield {
            type: 'system_info' as const,
            catId: this.catId,
            content: JSON.stringify({
              type: 'timeout_diagnostics',
              silenceDurationMs: event.silenceDurationMs,
              processAlive: event.processAlive,
              lastEventType: event.lastEventType,
              firstEventAt: event.firstEventAt,
              lastEventAt: event.lastEventAt,
              cliSessionId: event.cliSessionId,
              invocationId: event.invocationId,
              rawArchivePath: event.rawArchivePath,
              terminalContext: event.terminalContext,
            }),
            timestamp: Date.now(),
          };
          yield {
            type: 'error',
            catId: this.catId,
            error: `缅因猫 CLI 响应超时 (${Math.round(event.timeoutMs / 1000)}s${event.firstEventAt == null ? ', 未收到首帧' : ''})`,
            // F212 Phase A (云端 codex P2): timeout cliDiagnostics 也透传到 metadata.
            metadata: event.cliDiagnostics ? { ...metadata, cliDiagnostics: event.cliDiagnostics } : metadata,
            timestamp: Date.now(),
          };
          continue;
        }
        // F118 Phase C: Forward liveness warnings to frontend with catId
        if (isLivenessWarning(event)) {
          const warningEvent = event as { level?: string; silenceDurationMs?: number };
          log.warn(
            {
              catId: this.catId,
              invocationId: options?.invocationId,
              level: warningEvent.level,
              silenceMs: warningEvent.silenceDurationMs,
            },
            '[CodexAgent] liveness warning — CLI may be stuck',
          );
          yield {
            type: 'system_info' as const,
            catId: this.catId,
            content: JSON.stringify({ type: 'liveness_warning', ...event }),
            timestamp: Date.now(),
          };
          continue;
        }
        if (isCliError(event)) {
          if (providerRecovery) {
            yield {
              ...buildCodexProviderRecoveryTransition(
                this.catId,
                options?.invocationId,
                'failed',
                providerRecovery,
                'cli_error',
              ),
              metadata,
            };
            providerRecovery = null;
          }
          // F212 Phase H (Sol runtime forensics 2026-07-09 → Final确权 2026-07-10):
          // suppress branch DELETED. Provider layer previously masked exit=1-with-
          // substantive-output as a Codex 0.98+ false-positive; empirically that
          // masked 5 real terminal failures in 4 threads (archive pool 97449e4b /
          // 7c3fd591 / 2ffa505f / 261c3754 / 39f2bc4d), all with real turn.failed
          // upstream. Canonical truth source: cli-spawn synthesizes __cliError only
          // when !finalSemanticDone (spawnCli.ts + tmux-agent-spawner.ts), where
          //   finalSemanticDone := localFinalTerminal === 'completed'
          //                     || (localFinalTerminal === null && semanticDone)
          // — chronological `turn.failed` outranks a prior sticky abort (cloud R5
          // multi-turn fix), and the `sig aborted with no terminal event` contract
          // (Group A in cli-spawn.test.js) is preserved via the fallback. Any
          // isCliError reaching here is authentic — pass through.
          // Diagnostic: log full error details at info level for troubleshooting
          log.info(
            {
              catId: this.catId,
              exitCode: event.exitCode,
              signal: event.signal,
              message: event.message,
              reasonCode: event.reasonCode,
              publicSummary: event.cliDiagnostics?.publicSummary,
              safeExcerpt: event.cliDiagnostics?.safeExcerpt,
              debugRef: event.cliDiagnostics?.debugRef,
              recentStreamErrors,
            },
            '[codex-diag] CLI error exit — full diagnostics',
          );
          const base = formatCliExitError('Codex CLI', event);
          // F212 Phase A: forward cliDiagnostics on metadata for frontend folded panel (Phase B).
          yield {
            type: 'error',
            catId: this.catId,
            error: withRecentDiagnostics(base, recentStreamErrors),
            metadata: event.cliDiagnostics ? { ...metadata, cliDiagnostics: event.cliDiagnostics } : metadata,
            timestamp: Date.now(),
          };
          continue;
        }

        const currentEventType = codexEventType(event);
        // A Codex spawn can report turn.failed and then resume with a new turn in
        // the same process. The spawn layer owns chronological terminal truth;
        // only __cliError/__cliTimeout (handled above) prove recovery exhaustion.
        // Keep the tracker alive across intermediate turn.failed noise so the
        // next real progress event can resolve the same warning as recovered.
        if (providerRecovery && isCodexProviderRecoveryEvidence(event)) {
          yield {
            ...buildCodexProviderRecoveryTransition(
              this.catId,
              options?.invocationId,
              'recovered',
              providerRecovery,
              currentEventType,
            ),
            metadata,
          };
          providerRecovery = null;
        }

        // F212 Phase H: item.completed tracking removed (was used only for the deleted
        // suppress branch above). turn.completed / turn.failed handling below fires
        // semanticCompletionController.abort() → cli-spawn's `finalSemanticDone` fallback
        // (cell 3: signal aborted with no terminal event ever seen → still suppress).

        if (auditContext) {
          const lifecycle = extractCommandExecutionLifecycle(event);
          if (lifecycle) {
            const type =
              lifecycle.phase === 'started' ? AuditEventTypes.CLI_TOOL_STARTED : AuditEventTypes.CLI_TOOL_COMPLETED;

            this.auditLog
              .append({
                type,
                threadId: auditContext.threadId,
                data: {
                  invocationId: auditContext.invocationId,
                  userId: auditContext.userId,
                  catId: auditContext.catId,
                  tool: 'command_execution',
                  command: lifecycle.command,
                  ...(lifecycle.status ? { status: lifecycle.status } : {}),
                  ...(lifecycle.exitCode !== undefined ? { exitCode: lifecycle.exitCode } : {}),
                },
              })
              .catch((err) => {
                log.warn(
                  {
                    threadId: auditContext.threadId,
                    invocationId: auditContext.invocationId,
                    err,
                  },
                  '[audit] Codex CLI tool lifecycle write failed',
                );
              });
          }
        }

        // Keep quota/context and final billing metadata before the nonterminal transform.
        if (typeof event === 'object' && event !== null) {
          const raw = event as Record<string, unknown>;
          if (raw.type === 'app_server.context_usage') {
            metadata.usage = withCodexContextInput(metadata.usage, raw.last_input_tokens);
          }
          if (raw.type === 'app_server.account_quota') {
            const observation = raw.observation as NonNullable<TokenUsage['quotaSnapshots']>['first'];
            metadata.usage = {
              ...metadata.usage,
              quotaSnapshots: { first: metadata.usage?.quotaSnapshots?.first ?? observation, last: observation },
            };
          }
          if (raw.type === 'app_server.live_turn_completed') {
            invocationBillingObserved = true;
            const u = raw.usage as Record<string, unknown> | undefined;
            const usage = withCodexContextInput(metadata.usage, raw.last_input_tokens);
            usage.partialFields = [
              ...new Set([...(usage.partialFields ?? []), ...codexUsagePartialFields(raw.usage_partial_fields)]),
            ];
            if (typeof u?.input_tokens === 'number') usage.inputTokens = (usage.inputTokens ?? 0) + u.input_tokens;
            if (typeof u?.output_tokens === 'number') usage.outputTokens = (usage.outputTokens ?? 0) + u.output_tokens;
            if (typeof u?.cached_input_tokens === 'number')
              usage.cacheReadTokens = (usage.cacheReadTokens ?? 0) + u.cached_input_tokens;
            metadata.usage = usage;
          }
          if (raw.type === 'turn.completed') {
            semanticCompletionController.abort();
            invocationBillingObserved ||= raw.usage_scope === 'invocation';
            if (Object.hasOwn(raw, 'last_input_tokens'))
              metadata.usage = withCodexContextInput(metadata.usage, raw.last_input_tokens);
            const u = raw.usage as Record<string, unknown> | undefined;
            if (u) {
              const usage: TokenUsage = { ...metadata.usage };
              if (raw.usage_scope === 'invocation')
                usage.partialFields = codexUsagePartialFields(raw.usage_partial_fields);
              if (typeof u.input_tokens === 'number') usage.inputTokens = u.input_tokens;
              if (typeof u.output_tokens === 'number') usage.outputTokens = u.output_tokens;
              if (typeof u.cached_input_tokens === 'number') usage.cacheReadTokens = u.cached_input_tokens;
              // F24-fallback: turn.completed is always available from codex exec --json.
              // Note: Codex session token_count is a more accurate source for context fill;
              // this value may be overwritten by contextSnapshotResolver when available.
              if (
                typeof raw.last_input_tokens !== 'number' &&
                typeof u.input_tokens === 'number' &&
                !invocationBillingObserved
              )
                usage.lastTurnInputTokens = u.input_tokens;
              metadata.usage = usage;
            }
          }
        }

        if (reconnectNotice && providerRecovery) {
          yield {
            ...buildCodexProviderRecoveryTransition(
              this.catId,
              options?.invocationId,
              'reconnecting',
              providerRecovery,
            ),
            metadata,
          };
          continue;
        }

        const result = transformCodexEvent(event, this.catId, codexStreamState, {
          approvalSurface: invocationApprovalSurface,
        });
        if (result !== null) {
          if (Array.isArray(result)) {
            for (const msg of result) {
              if (msg.semanticEvent?.kind === 'subexecution') {
                appendProviderSubexecutionEvent(metadata, msg.semanticEvent);
              }
              if (msg.type === 'session_init' && msg.sessionId) {
                metadata.sessionId = msg.sessionId;
              }
              yield { ...msg, metadata };
            }
          } else {
            if (result.semanticEvent?.kind === 'subexecution') {
              appendProviderSubexecutionEvent(metadata, result.semanticEvent);
            }
            if (result.type === 'session_init' && result.sessionId) {
              metadata.sessionId = result.sessionId;
            }
            yield { ...result, metadata };
          }
        }
      }

      if (providerRecovery) {
        yield {
          ...buildCodexProviderRecoveryTransition(
            this.catId,
            options?.invocationId,
            'recovered',
            providerRecovery,
            'process_completed',
          ),
          metadata,
        };
        providerRecovery = null;
      }

      const finalSignature = finalizeCodexStream(codexStreamState, this.catId);
      if (finalSignature) {
        yield { ...finalSignature, metadata };
      }

      // F319: record what the upstream said it served. Absent = unobserved; a
      // different value than the requested slug is surfaced in-thread before done.
      const hostServedModelEntry =
        observeServedModel && useAppServer && metadata.sessionId
          ? codexHostServedModels.lookup(metadata.sessionId, servedModelObservationSince)
          : undefined;
      const servedModelSnapshot =
        servedModelTracker?.snapshot() ??
        (hostServedModelEntry ? snapshotFromHostEntry(hostServedModelEntry) : undefined);
      if (servedModelSnapshot) {
        metadata.servedModel = servedModelSnapshot.servedModel;
        metadata.servedResponseId = servedModelSnapshot.servedResponseId;
        metadata.servedModelSource = servedModelSnapshot.servedModelSource;
        metadata.modelVerified = true;
        // Phase B.2: per-turn upstream frame facts (informational; none of them is a reroute signal).
        if (servedModelSnapshot.upstreamTurnStateLength !== undefined) {
          metadata.upstreamTurnStateLength = servedModelSnapshot.upstreamTurnStateLength;
        }
        if (servedModelSnapshot.upstreamSafetyBufferingFasterModel) {
          metadata.upstreamSafetyBufferingFasterModel = servedModelSnapshot.upstreamSafetyBufferingFasterModel;
        }
        if (servedModelSnapshot.upstreamSafetyBuffering !== undefined) {
          metadata.upstreamSafetyBuffering = servedModelSnapshot.upstreamSafetyBuffering;
        }
        const mismatch = buildCodexServedModelMismatchEvent({
          catId: this.catId,
          requestedModel: metadata.model,
          servedModel: servedModelSnapshot.servedModel,
          servedResponseId: servedModelSnapshot.servedResponseId,
          occurredAt: Date.now(),
          ...(options?.invocationId ? { invocationId: options.invocationId } : {}),
          eventType: servedModelTracker?.latest()?.eventType ?? hostServedModelEntry?.eventType,
          carrier: useAppServer ? 'app_server' : 'exec',
        });
        if (mismatch) {
          log.warn(
            {
              catId: this.catId,
              requestedModel: metadata.model,
              servedModel: servedModelSnapshot.servedModel,
              servedResponseId: servedModelSnapshot.servedResponseId,
              invocationId: options?.invocationId,
            },
            '[F319] upstream served a different model than requested',
          );
          yield {
            type: 'provider_signal' as const,
            catId: this.catId,
            semanticEvent: mismatch,
            metadata,
            timestamp: mismatch.occurredAt,
          };
        }
      }

      // Estimate cost from pricing table when CLI doesn't provide costUsd.
      // MUST run BEFORE contextSnapshotResolver — the resolver overwrites
      // metadata.usage.inputTokens/outputTokens with context-fill values for
      // display, but cost estimation needs the original turn.completed totals
      // which reflect cumulative billing (cloud P2 fix).
      // Use the served model when observed (F319) — the requested slug is what we
      // asked for, not necessarily what ran — else metadata.model (= effectiveModel)
      // rather than getCatModel() which misses per-invocation overrides (review P1-2).
      const pricedModel = metadata.servedModel ?? metadata.model;
      const completeNativeBill =
        !invocationBillingObserved ||
        (!metadata.usage?.partialFields?.length &&
          [metadata.usage?.inputTokens, metadata.usage?.outputTokens, metadata.usage?.cacheReadTokens].every(
            (value) => typeof value === 'number',
          ));
      if (metadata.usage && metadata.usage.costUsd == null && pricedModel && completeNativeBill) {
        const inputTokens = metadata.usage.inputTokens ?? metadata.usage.lastTurnInputTokens ?? 0;
        const outputTokens = metadata.usage.outputTokens ?? 0;
        if (inputTokens > 0 || outputTokens > 0) {
          const estimated = estimateCostFromTokens(
            pricedModel,
            inputTokens,
            outputTokens,
            metadata.usage.cacheReadTokens,
          );
          if (estimated != null) {
            metadata.usage.costUsd = estimated;
            metadata.usage.costEstimated = true;
          }
        }
      }

      if (!native && metadata.sessionId && finalAccountEnv.CODEX_HOME) {
        try {
          const confirmedQuotaWindows = passiveQuotaTracker?.confirmedWindowsFor(metadata.sessionId) ?? [];
          const snapshot = await this.contextSnapshotResolver(
            metadata.sessionId,
            join(finalAccountEnv.CODEX_HOME, 'sessions'),
            { rateLimitsTurnWindows: confirmedQuotaWindows },
          );
          if (snapshot) {
            const usage: TokenUsage = metadata.usage ? { ...metadata.usage } : {};
            usage.contextUsedTokens = snapshot.contextUsedTokens;
            usage.contextWindowSize = snapshot.contextWindowTokens;
            usage.lastTurnInputTokens = snapshot.contextUsedTokens;
            // Codex turn.completed usage can be CLI-session cumulative. When
            // token_count is available, prefer last_token_usage for this turn.
            // For Codex, each Clowder AI invocation is one CLI turn, so
            // last_token_usage is the invocation input, not a session total.
            if (!options?.liveCompanion && !invocationBillingObserved) usage.inputTokens = snapshot.contextUsedTokens;

            if (snapshot.contextResetsAtMs != null) {
              usage.contextResetsAtMs = snapshot.contextResetsAtMs;
            }
            if (!options?.liveCompanion && !invocationBillingObserved) {
              if (snapshot.lastCachedInputTokens != null) {
                usage.cacheReadTokens = snapshot.lastCachedInputTokens;
              } else {
                delete usage.cacheReadTokens;
              }
              if (snapshot.lastOutputTokens != null) {
                usage.outputTokens = snapshot.lastOutputTokens;
              } else {
                delete usage.outputTokens;
              }
            }

            metadata.usage = usage;
            if (passiveQuotaLaunch && confirmedQuotaWindows.length > 0 && snapshot.rateLimits) {
              observeCodexSessionQuota({
                root: passiveQuotaLaunch.root,
                accountRef: passiveQuotaLaunch.accountRef,
                credentialHome: passiveQuotaLaunch.credentialHome,
                managed: passiveQuotaLaunch.managed,
                expectedIdentity: passiveQuotaLaunch.launchIdentity,
                invocationStartedAt: confirmedQuotaWindows[0].startMs,
                rateLimits: snapshot.rateLimits,
              });
            }
          }
        } catch (err) {
          log.warn(
            {
              sessionId: metadata.sessionId,
              err,
            },
            '[codex] failed to resolve session context snapshot',
          );
        }
      }

      // F172 Phase B: Scan for generated images and publish to /uploads/
      if (!native && metadata.sessionId && finalAccountEnv.CODEX_HOME) {
        try {
          const published = await scanAndPublishCodexImages({
            codexSessionId: metadata.sessionId,
            uploadDir: options?.uploadDir,
            codexHome: finalAccountEnv.CODEX_HOME,
            ...(imageSource ? { nativeSource: imageSource } : {}),
          });
          for (const img of published) {
            yield {
              type: 'system_info' as const,
              catId: this.catId,
              content: JSON.stringify({ type: 'rich_block', block: img.richBlock, provenance: img.provenance }),
              metadata,
              timestamp: Date.now(),
            };
          }
        } catch (err) {
          log.warn({ sessionId: metadata.sessionId, err }, '[F172] codex image scan failed');
        }
      }

      yield { type: 'done', catId: this.catId, metadata, timestamp: Date.now() };
    } catch (err) {
      const rawError = err instanceof Error ? err.message : String(err);
      // The bounded same-session retry has already finished. Preserve this
      // typed refusal before the generic Host execution-finally cleanup.
      if (err instanceof CodexActiveWriterRecoveryError) await options?.liveCompanion?.fail?.(err);
      if (providerRecovery) {
        yield {
          ...buildCodexProviderRecoveryTransition(
            this.catId,
            options?.invocationId,
            'failed',
            providerRecovery,
            'service_exception',
          ),
          metadata,
        };
        providerRecovery = null;
      }
      const cancellationCode = err instanceof CodexLiveStartupCancelledError ? err.code : undefined;
      if (cancellationCode || startupRecovery?.stage === 'cancelled') {
        // An owner Stop is a terminal cancellation, not a retryable provider failure.
        yield { type: 'done', catId: this.catId, errorCode: cancellationCode, metadata, timestamp: Date.now() };
        return;
      }
      const requiredToolsError = err instanceof CodexRequiredToolsUnavailableError ? err : undefined;
      const requiredToolsUnavailable = requiredToolsError?.details;
      const startupFailure = startupRecovery?.stage === 'failed' ? startupRecovery.diagnostics : undefined;
      const visibleError = startupFailure
        ? startupFailure.publicSummary
        : requiredToolsError
          ? requiredToolsError.message
          : capacityRecoveryBlocked
            ? `自动续跑已安全停止（${capacityRecoveryBlocked.reason}）；系统已保留并显示本轮断点，没有猜测或切换任务。`
            : err instanceof CodexActiveWriterRecoveryError
              ? '原生会话恢复仍被 active writer 拒绝；系统已拒绝自动替换或封存当前会话。请稍后重试。'
              : rawError;
      const errorMetadata =
        carrierMode === 'app_server'
          ? {
              ...metadata,
              ...(requiredToolsUnavailable ? { requiredToolsUnavailable } : {}),
              ...(capacityRecoveryBlocked
                ? {
                    upstreamError: {
                      kind: 'capacity' as const,
                      transient: true,
                      rawReason: rawError,
                    },
                  }
                : {}),
              cliDiagnostics:
                startupFailure ??
                errorEvidence.diagnostics(err, {
                  command: 'codex app-server',
                  exitCode: null,
                  signal: null,
                  ...(options?.invocationId ? { invocationId: options.invocationId } : {}),
                }),
            }
          : metadata;
      yield {
        type: 'error',
        catId: this.catId,
        error: visibleError,
        ...(requiredToolsUnavailable ? { errorCode: REQUIRED_TOOLS_UNAVAILABLE } : {}),
        metadata: errorMetadata,
        timestamp: Date.now(),
      };
      // Guarantee done after error so invoke-single-cat can set isFinal correctly
      yield {
        type: 'done',
        catId: this.catId,
        ...(requiredToolsUnavailable ? { errorCode: REQUIRED_TOOLS_UNAVAILABLE } : {}),
        metadata: errorMetadata,
        timestamp: Date.now(),
      };
    }
  }
}
