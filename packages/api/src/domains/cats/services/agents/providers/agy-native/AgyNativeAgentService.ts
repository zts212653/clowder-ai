import { resolve } from 'node:path';
import type { AgyProfileConfig, CatId } from '@cat-cafe/shared';
import { spawnCli } from '../../../../../../utils/cli-spawn.js';
import { CliRawArchive } from '../../../session/CliRawArchive.js';
import type {
  AgentFreshnessCarrierCapability,
  AgentMessage,
  AgentService,
  AgentServiceOptions,
  MessageMetadata,
  ProviderCompactionObservation,
  ProviderContinuityPreflight,
  ToolExecutionPolicy,
} from '../../../types.js';
import type { RawArchiveSink } from '../codex-audit-hooks.js';
import { compileL0ViaSubprocess } from '../l0-compiler.js';
import { captureWatcherOptions } from '../watcher-invocation-options.js';
import { createAgyNativeContinuityInput } from './agy-native-continuity.js';
import { AgyNativeResumeMismatchError, AgyNativeStartupError } from './agy-native-errors.js';
import { assertAgyMemberAccount, captureAgyMemberOptions } from './agy-native-member.js';
import { preflightAgyNativeWorkspace } from './agy-native-policy.js';
import { AgyNativeProfileBusyError } from './agy-native-profile-turn.js';
import { asRecord } from './agy-native-stream-validation.js';
import { assertSafeAgyAccountEnv } from './launch/agy-native-launch-env.js';
import { prepareAgyNativeLaunchWithProgress } from './launch/agy-native-launch-progress.js';
import { hostAgyNativeAgentName } from './launch/agy-session-compatibility.js';
import { runAgyNativeInvocation } from './run/agy-native-invocation.js';

export interface AgyNativeAgentServiceConfig {
  readonly catId: CatId;
  readonly profile: AgyProfileConfig;
  readonly command?: string;
  readonly l0CompilerFn?: typeof compileL0ViaSubprocess;
  readonly rawArchive?: RawArchiveSink;
  readonly spawnCliFn?: typeof spawnCli;
}

function hasUnsupportedNativeOverrides(
  model: string,
  profile: AgyProfileConfig,
  options?: AgentServiceOptions,
): boolean {
  return (
    !model ||
    !profile.enabled ||
    Boolean(options?.cliConfigArgs?.length) ||
    (options?.toolExecutionPolicy !== undefined &&
      options.toolExecutionPolicy.mode !== 'read_only' &&
      options.toolExecutionPolicy.mode !== 'watcher_panel' &&
      !(options.toolExecutionPolicy.mode === 'plugin_native' && options.pluginNativeLaunch))
  );
}

/** One CLI process per invocation; operator-approved native execution and separately scoped host MCP. */
export class AgyNativeAgentService implements AgentService {
  readonly catId: CatId;
  private readonly model: string;
  private readonly profile: AgyProfileConfig;
  private readonly command: string | undefined;
  private readonly l0CompilerFn: typeof compileL0ViaSubprocess;
  private readonly rawArchive: RawArchiveSink;
  private readonly spawnCliFn: typeof spawnCli;

  constructor(config: AgyNativeAgentServiceConfig) {
    this.catId = config.catId;
    this.model = config.profile.model?.trim() ?? '';
    this.profile = config.profile;
    this.command = config.command;
    this.l0CompilerFn = config.l0CompilerFn ?? compileL0ViaSubprocess;
    this.spawnCliFn = config.spawnCliFn ?? spawnCli;
    this.rawArchive = config.rawArchive ?? new CliRawArchive();
  }

  get executionModel(): string {
    return this.model;
  }

  injectsL0Natively(): boolean {
    return true;
  }

  supportsToolExecutionPolicy(policy: ToolExecutionPolicy): boolean {
    return (
      policy.mode === 'watcher_panel' ||
      policy.mode === 'read_only' ||
      (policy.mode === 'plugin_native' && Boolean(policy.memberSession))
    );
  }

  watcherMemberCapability(): import('@cat-cafe/shared').WatcherMemberCapability {
    return { supported: true, context: 'ordinary', readOnly: 'tools' };
  }

  assertScopedMemberAccount = assertAgyMemberAccount;

  freshnessCarrierCapability(): AgentFreshnessCarrierCapability {
    return {
      provider: 'google',
      carrier: 'agy_stream_json',
      deliverySemantics: 'queued_internal_turn',
      activeInvocationGuidance: 'supported',
    };
  }

  contextCapability(): import('../../../types.js').AgentContextCapability {
    return {
      provider: 'google',
      carrier: 'agy_stream_json',
      reportsRuntimeWindow: false,
      authoritativeUsage: true,
      usageTelemetry: 'available',
      nativeWindowControl: false,
      nativeCompressionControl: true,
      observesCompression: true,
      reason: 'AGY model-step input plus cached input reports current context; result usage is session cumulative',
    };
  }

  async requestNativeCompaction(
    input: Parameters<NonNullable<AgentService['requestNativeCompaction']>>[0],
  ): Promise<ProviderCompactionObservation> {
    const binding = input.nativeSessionBinding;
    if (!binding || binding.cliSessionId !== input.sessionId) throw new Error('agy_native_session_owner_unavailable');
    const metadata: MessageMetadata = { provider: 'google', model: this.model, modelVerified: false };
    let observation: ProviderCompactionObservation | undefined;
    let failed = false;
    let busy = false;
    for await (const message of this.invokeTurn(
      '/compact',
      metadata,
      {
        sessionId: input.sessionId,
        frozenL0Input: input.frozenL0Input,
        nativeSessionBinding: binding,
        requireExactResume: true,
        workingDirectory: binding.workspaceRoot,
        invocationId: input.invocationId,
        signal: AbortSignal.timeout(input.timeoutMs),
      },
      { ...(input.userId ? { userId: input.userId } : {}) },
    )) {
      if (message.contextCompaction && 'event' in message.contextCompaction) {
        observation = message.contextCompaction.event;
        await input.onObserved?.(observation);
      }
      if (message.type === 'error') {
        failed = true;
        busy ||= message.errorCode === 'AGY_NATIVE_BUSY';
      }
    }
    if (busy) throw new Error('agy_native_session_owner_unavailable');
    if (failed || !observation) throw new Error('agy_native_compaction_failed');
    return observation;
  }

  async *invoke(prompt: string, options?: AgentServiceOptions): AsyncIterable<AgentMessage> {
    yield* this.invokeAndDrain(prompt, options);
  }

  async *invokeWithContinuityPreflight(
    preflight: ProviderContinuityPreflight,
    options?: AgentServiceOptions,
  ): AsyncIterable<AgentMessage> {
    yield* this.invokeAndDrain('', options, preflight);
  }

  private async *invokeAndDrain(
    prompt: string,
    options?: AgentServiceOptions,
    preflight?: ProviderContinuityPreflight,
  ): AsyncIterable<AgentMessage> {
    const metadata: MessageMetadata = { provider: 'google', model: this.model, modelVerified: false };
    const failure = (code: string, message: string): AgentMessage[] => [
      { type: 'error', catId: this.catId, errorCode: code, error: message, metadata, timestamp: Date.now() },
      { type: 'done', catId: this.catId, errorCode: code, metadata, timestamp: Date.now() },
    ];
    if (options?.signal?.aborted) {
      yield* failure('AGY_CANCELLED', 'AGY native turn was cancelled before launch');
      return;
    }
    let terminal: AgentMessage | undefined;
    for await (const message of this.invokeTurn(prompt, metadata, options, undefined, preflight)) {
      if (message.type === 'done') terminal = message;
      else yield message;
    }
    // Provider cleanup is complete before any terminal can release host custody.
    if (terminal) yield terminal;
  }

  private async *invokeTurn(
    prompt: string,
    metadata: MessageMetadata,
    options?: AgentServiceOptions,
    compactionControl?: { readonly userId?: string },
    preflight?: ProviderContinuityPreflight,
  ): AsyncGenerator<AgentMessage> {
    const failure = (code: string, message: string): AgentMessage[] => [
      { type: 'error', catId: this.catId, errorCode: code, error: message, metadata, timestamp: Date.now() },
      { type: 'done', catId: this.catId, errorCode: code, metadata, timestamp: Date.now() },
    ];
    let disposeCredentials: (() => void | Promise<void>) | undefined;
    try {
      const member = captureAgyMemberOptions(options);
      options = member ?? captureWatcherOptions(options) ?? options;
      await member?.pluginNativeLaunch?.assertCurrent();
      if (hasUnsupportedNativeOverrides(this.model, this.profile, options)) {
        throw new Error('AGY native requires an explicit profile/model and refuses CLI overrides');
      }
      assertSafeAgyAccountEnv(options?.accountEnv);
      if (!options?.workingDirectory) throw new Error('AGY native requires an explicit workingDirectory');
      const workspace = resolve(options.workingDirectory);
      const expectedAgentMode =
        options?.toolExecutionPolicy?.mode === 'watcher_panel'
          ? 'watcher'
          : member
            ? 'member'
            : options.toolExecutionPolicy?.mode === 'read_only'
              ? 'readonly'
              : 'normal';
      const workspacePreflight = preflightAgyNativeWorkspace(workspace, {
        hostAgentName: hostAgyNativeAgentName(this.catId, expectedAgentMode),
        allowWorkspaceExecutableConfig:
          expectedAgentMode === 'normal' && this.profile.allowWorkspaceExecutableConfig === true,
      });
      if (!workspacePreflight.ok) {
        yield* failure(
          'AGY_WORKSPACE_CUSTOMIZATION',
          `AGY workspace refused (${workspacePreflight.reason}): ${workspacePreflight.path}`,
        );
        return;
      }
      const body = await this.l0CompilerFn({
        frozenInput: options?.frozenL0Input,
        requireFrozenInput: true,
        catId: this.catId as string,
        userId: compactionControl?.userId ?? options?.callbackEnv?.CAT_CAFE_USER_ID,
        projection: member ? 'scoped-member' : 'owner',
        ...(member ? { runtimeModel: this.model } : {}),
      });
      await member?.pluginNativeLaunch?.assertCurrent();
      const launch = yield* prepareAgyNativeLaunchWithProgress(
        {
          catId: this.catId,
          model: this.model,
          profileConfig: this.profile,
          workspace,
          prompt,
          body,
          ...(compactionControl ? { controlOperation: 'compact' as const } : {}),
          ...(this.command ? { command: this.command } : {}),
          ...(options ? { options } : {}),
        },
        metadata,
      );
      disposeCredentials = launch.disposeCredentials;
      metadata.model = launch.effectiveModel;
      const rawArchivePath = options?.invocationId ? this.rawArchive.getPath?.(options.invocationId) : undefined;
      if (rawArchivePath) metadata.diagnostics = { agyNative: { rawArchivePath } };
      const continuityInput = preflight ? createAgyNativeContinuityInput(launch, preflight, options) : undefined;
      if (!continuityInput) await options?.beforeProviderLaunch?.(launch.preparedRequest);
      await member?.pluginNativeLaunch?.assertCurrent();
      yield* runAgyNativeInvocation({
        catId: this.catId,
        model: launch.effectiveModel,
        prompt,
        launch,
        metadata,
        rawArchive: this.rawArchive,
        spawnCliFn: this.spawnCliFn,
        options,
        continuityInput,
        rawArchivePath,
        compactionRequested: compactionControl !== undefined,
      });
    } catch (error) {
      const cancelled = options?.signal?.aborted === true;
      if (!cancelled && error instanceof AgyNativeStartupError && error.cliDiagnostics) {
        metadata.cliDiagnostics = error.cliDiagnostics;
      }
      if (!cancelled && error instanceof AgyNativeResumeMismatchError) {
        metadata.diagnostics = {
          ...metadata.diagnostics,
          agyNative: { ...asRecord(metadata.diagnostics?.agyNative), resumeMismatchPhase: error.phase },
        };
      }
      yield* failure(
        cancelled
          ? 'AGY_CANCELLED'
          : error instanceof AgyNativeProfileBusyError
            ? 'AGY_NATIVE_BUSY'
            : error instanceof AgyNativeResumeMismatchError
              ? 'AGY_NATIVE_RESUME_MISMATCH'
              : 'AGY_NATIVE_PREFLIGHT',
        cancelled ? 'AGY native turn was cancelled' : error instanceof Error ? error.message : String(error),
      );
    } finally {
      await disposeCredentials?.();
    }
  }
}
