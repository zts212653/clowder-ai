import { isAbsolute, resolve } from 'node:path';
import type { EffortLevel, Options } from '@anthropic-ai/claude-agent-sdk';
import type { CatId } from '@cat-cafe/shared';
import { applyClaudeTokenAccountEnv } from '../../../../../config/claude-token-account.js';
import { composeClaudeTokenSettingsDocument } from '../../../../../config/claude-token-settings.js';
import { buildChildEnv } from '../../../../../utils/cli-spawn.js';
import type { AgentServiceOptions, PreparedProviderRequestV1 } from '../../types.js';
import {
  ANTHROPIC_PROFILE_MODE_KEY,
  buildClaudeEnvOverrides,
  resolveClaudeEffortLevel,
  resolveClaudeModelSelection,
  SUBSCRIPTION_MODE_DENY_KEYS,
} from './ClaudeAgentService.js';
import {
  freezeClaudeCacheRetentionMemory,
  validateClaudeCacheRetentionReplay,
  withClaudeCacheRetentionToolDenial,
} from './claude-cache-retention-replay.js';
import { composeManagedSettingsDocument } from './claude-compaction-launch-plan.js';
import { resolveClaudeMcpConfig } from './claude-mcp-config.js';
import {
  applyClaudeMemberEnvironment,
  CLAUDE_MEMBER_SETTINGS,
  captureClaudeMemberOptions,
  claudeMemberToolPattern,
} from './claude-scoped-native.js';
import { withClaudeContinuityMarkerHook } from './claude-sdk-continuity.js';
import { type ClaudeSdkRuntime, captureClaudeSdkRuntime, claudeSdkRuntimeOptions } from './claude-sdk-runtime.js';
import { withClaudeSecretHooks } from './claude-secret-hook-settings.js';
import { appendLocalImagePathHints, collectImageAccessDirectories } from './image-cli-bridge.js';
import { extractTrustedImagePaths } from './image-paths.js';
import { compileL0ViaSubprocess } from './l0-compiler.js';
import { writeInvocationMcpConfigFile } from './session-credential-file.js';
import { captureWatcherOptions, claudeWatcherToolAllowed } from './watcher-invocation-options.js';

function effortValue(effort: string): EffortLevel | undefined {
  if (!effort) return undefined;
  if (effort === 'low' || effort === 'medium' || effort === 'high' || effort === 'xhigh' || effort === 'max')
    return effort;
  throw new Error(`claude_sdk_effort_unsupported:${effort}`);
}

/** Pass operator flags through the SDK's public extraArgs, reserving harness-owned settings. */
export function sdkOperatorArgs(args: readonly string[]): {
  extraArgs: Record<string, string | null>;
  settings?: string;
  additionalDirectories?: string[];
} {
  const extraArgs: Record<string, string | null> = {};
  const additionalDirectories: string[] = [];
  let settings: string | undefined;
  const reserved = new Set([
    'system-prompt',
    'system-prompt-file',
    'system-prompt-snapshot',
    'append-system-prompt',
    'append-system-prompt-file',
    'input-format',
    'output-format',
    'mcp-config',
    'strict-mcp-config',
    'tools',
    'permission-mode',
    'resume',
  ]);
  const parts = args
    .flatMap((arg) => {
      const trimmed = arg.trim();
      const tag = trimmed.match(/^(--[^\s=]+)\s+([\s\S]+)$/u);
      return tag ? [tag[1], tag[2]] : [trimmed];
    })
    .filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    const arg = parts[i];
    if (!arg.startsWith('--')) throw new Error('claude_sdk_operator_args_invalid');
    const [name, ...suffix] = arg.slice(2).split('=');
    const value = suffix.length ? suffix.join('=') : parts[i + 1] && !parts[i + 1].startsWith('--') ? parts[++i] : null;
    if (name === 'settings') {
      if (!value) throw new Error('cli_config_args_settings_missing_value');
      settings = value;
    } else if (name === 'add-dir') {
      if (!value) throw new Error('cli_config_args_add_dir_missing_value');
      additionalDirectories.push(value);
    } else if (!reserved.has(name)) extraArgs[name] = value;
  }
  return {
    extraArgs,
    ...(settings === undefined ? {} : { settings }),
    ...(additionalDirectories.length ? { additionalDirectories } : {}),
  };
}

export async function prepareClaudeSdkLaunch(input: {
  catId: CatId;
  model: string;
  prompt: string;
  mcpServerPath?: string;
  l0CompilerFn: typeof compileL0ViaSubprocess;
  abortController: AbortController;
  runtime?: ClaudeSdkRuntime;
  options?: AgentServiceOptions;
  /** F296 continuity seam: register the SessionStart startup|resume marker hook. */
  continuityMarker?: boolean;
}): Promise<{
  prompt: string;
  model: string;
  request: PreparedProviderRequestV1;
  imagePaths: readonly string[];
  sdkOptions: Options;
}> {
  const { catId } = input;
  const member = captureClaudeMemberOptions(input.options);
  const observer = captureWatcherOptions(input.options);
  const options = member ?? observer ?? input.options;
  const retentionReplay = validateClaudeCacheRetentionReplay(options);
  const watcher = Boolean(observer);
  const isolated = Boolean(member) || watcher;
  const launch = member?.pluginNativeLaunch;
  await launch?.assertCurrent();
  if (options?.signal?.aborted) throw options.signal.reason ?? new Error('Invocation cancelled');
  // Alternate spawn transports cannot silently be ignored by this carrier.
  if (options?.spawnCliOverride) throw new Error('claude_sdk_spawn_override_unsupported');
  const runtime =
    options?.claudeSdkRuntime ?? input.runtime ?? (await captureClaudeSdkRuntime('claude', options?.signal));
  const readOnly = options?.toolExecutionPolicy?.mode === 'read_only';
  const imagePaths = await extractTrustedImagePaths(
    options?.contentBlocks,
    options?.uploadDir,
    options?.resolveTrustedImagePath,
  );
  const prompt = appendLocalImagePathHints(input.prompt, imagePaths);
  const { effectiveModel, useEnvModelOverride } = member
    ? { effectiveModel: options?.executionPreferences?.model ?? input.model, useEnvModelOverride: false }
    : resolveClaudeModelSelection(options?.callbackEnv, options?.executionPreferences?.model ?? input.model);
  const effort = effortValue(
    resolveClaudeEffortLevel(catId, effectiveModel, options?.reasoningEffortOverride, options?.executionPreferences),
  );
  const l0 =
    retentionReplay?.nativeSystemPrompt ??
    (await input.l0CompilerFn({
      frozenInput: options?.frozenL0Input,
      requireFrozenInput: true,
      catId,
      userId: options?.callbackEnv?.CAT_CAFE_USER_ID ?? options?.auditContext?.userId,
      ...(member ? { projection: 'scoped-member' as const, runtimeModel: effectiveModel } : {}),
    }));
  const appendSystemPrompt = retentionReplay ? retentionReplay.appendSystemPrompt : options?.systemPrompt;
  const nativeInstructions = [
    { body: l0, injectionDecision: 'native_l0_compiled' },
    ...(appendSystemPrompt ? [{ body: appendSystemPrompt, injectionDecision: 'route_append_system_prompt' }] : []),
  ];
  const mcpResolution =
    !readOnly && !member && options?.callbackEnv && input.mcpServerPath
      ? await resolveClaudeMcpConfig({
          frozenNativeMcpConfig: options?.frozenNativeMcpConfig,
          callbackEnv: options.callbackEnv,
          workingDirectory: options.workingDirectory,
          mcpServerPath: input.mcpServerPath,
          toolExecutionPolicy: options.toolExecutionPolicy,
        })
      : undefined;
  const mcpServers = launch
    ? {
        [launch.server.name]: {
          alwaysLoad: true,
          command: launch.server.command,
          args: launch.server.args,
          cwd: launch.server.workingDirectory,
          env: launch.server.env,
        },
      }
    : (mcpResolution?.servers ?? {});
  const operator = sdkOperatorArgs(readOnly || isolated ? [] : (options?.cliConfigArgs ?? []));
  const additionalDirectories = [
    ...new Set([...(operator.additionalDirectories ?? []), ...collectImageAccessDirectories(imagePaths)]),
  ];
  const plan = options?.compactionLaunchPlan;
  const settingSources: NonNullable<Options['settingSources']> =
    readOnly || isolated
      ? []
      : options?.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'api_key'
        ? ['project', 'local']
        : ['user', 'project', 'local'];
  const accountSettings =
    !member && options?.claudeTokenAccount
      ? await composeClaudeTokenSettingsDocument(
          watcher ? CLAUDE_MEMBER_SETTINGS : operator.settings,
          options?.workingDirectory,
          settingSources,
        )
      : operator.settings;
  const composedSettings = plan?.ready
    ? composeManagedSettingsDocument(plan, accountSettings, options?.workingDirectory)
    : accountSettings;
  const ordinarySettings = member
    ? CLAUDE_MEMBER_SETTINGS
    : watcher
      ? (composedSettings ?? CLAUDE_MEMBER_SETTINGS)
      : readOnly
        ? composedSettings
        : withClaudeSecretHooks(composedSettings, options?.workingDirectory);
  const retainedSettings = retentionReplay
    ? withClaudeCacheRetentionToolDenial(ordinarySettings ?? '{}')
    : ordinarySettings;
  // F296: only the continuity seam needs the provider to announce its session
  // before stdin is read; ordinary launches keep their exact settings.
  const settings = input.continuityMarker
    ? withClaudeContinuityMarkerHook(retainedSettings, options?.workingDirectory)
    : retainedSettings;
  const overrides = {
    ...buildClaudeEnvOverrides(options?.callbackEnv, {
      contextNativeWindowTokens: options?.contextNativeWindowTokens,
    }),
    ...options?.accountEnv,
  };
  if (options?.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'subscription')
    for (const key of SUBSCRIPTION_MODE_DENY_KEYS) overrides[key] = null;
  applyClaudeTokenAccountEnv(overrides, options?.claudeTokenAccount);
  if (isolated) applyClaudeMemberEnvironment(overrides);
  if (retentionReplay) freezeClaudeCacheRetentionMemory(overrides);
  const env = buildChildEnv(overrides, { workingDirectory: options?.workingDirectory });
  // Opt in after account/env assembly so inherited SDK labels cannot overwrite the app label.
  // The native CLI also branches on this label; it is not a telemetry-only setting.
  const entrypoint = process.env.CAT_CAFE_CLAUDE_SDK_ENTRYPOINT?.trim();
  if (entrypoint && entrypoint !== 'cat-cafe' && entrypoint !== 'sdk-ts')
    throw new Error('claude_sdk_entrypoint_invalid: use cat-cafe or sdk-ts');
  // The label is a subscription-metering experiment. With an Anthropic API key the
  // platform rejected every request under `cat-cafe` as "Credit balance is too low"
  // (2026-11-17, same key fine under sdk-ts), so API-key accounts keep the SDK default.
  if (entrypoint && options?.callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] !== 'api_key')
    env.CLAUDE_CODE_ENTRYPOINT = entrypoint;
  // SDK 0.3.285 otherwise hides session_state_changed as sdk_host_only. Native
  // idle is the drain receipt for background agents AND their report turns.
  env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';
  if (readOnly) env.CAT_CAFE_READONLY = 'true';
  const request: PreparedProviderRequestV1 = Object.freeze({
    v: 1,
    message: Object.freeze({ body: prompt }),
    nativeInstructions: Object.freeze(nativeInstructions.map((entry) => Object.freeze(entry))),
    runtime: Object.freeze({
      provider: 'anthropic',
      carrier: 'agent_sdk',
      ...(effectiveModel ? { model: effectiveModel } : {}),
      protocol: 'sdk-streaming-input',
      reasoningEffort: effort,
      ...(readOnly ? { toolExecutionPolicy: 'read_only' as const } : {}),
    }),
    tools: Object.freeze({
      finalSurface: readOnly ? ('exact' as const) : ('declared_only' as const),
      declaredServerNames: Object.freeze(Object.keys(mcpServers).sort()),
      ...(readOnly ? { catCafeSchemas: Object.freeze([]) } : {}),
    }),
    providerNativeVisibility: 'unknown',
  });
  // The continuity seam records its exact bytes after `settle`; recording the
  // pre-verdict placeholder here would describe a request that never ships.
  if (!input.continuityMarker) await options?.beforeProviderLaunch?.(request);
  await launch?.assertCurrent();
  return {
    prompt,
    model: effectiveModel,
    request,
    imagePaths,
    sdkOptions: {
      ...(await claudeSdkRuntimeOptions(runtime, env, options?.signal)),
      abortController: input.abortController,
      ...(options?.workingDirectory ? { cwd: options.workingDirectory } : {}),
      ...(!useEnvModelOverride && effectiveModel ? { model: effectiveModel } : {}),
      effort,
      // L0 is compiled per invocation. A bare string is recorded on the first
      // request and resent verbatim on every resume (SDK snapshot default), so a
      // long-lived thread would keep the L0 it was born with.
      systemPrompt: {
        type: 'custom',
        prompt: nativeInstructions.map((entry) => entry.body).join('\n\n'),
        snapshot: false,
      },
      includePartialMessages: true,
      permissionMode: isolated ? 'default' : readOnly ? 'plan' : 'bypassPermissions',
      ...(readOnly || isolated ? { tools: [] } : { allowDangerouslySkipPermissions: true }),
      ...(launch ? { allowedTools: [claudeMemberToolPattern(launch.server.name)], persistSession: false } : {}),
      ...(watcher
        ? {
            canUseTool: async (name: string, toolInput: Record<string, unknown>) =>
              claudeWatcherToolAllowed(name, options!.toolExecutionPolicy!)
                ? { behavior: 'allow' as const, updatedInput: toolInput }
                : { behavior: 'deny' as const, message: 'watcher_tool_not_allowed' },
          }
        : {}),
      strictMcpConfig: true,
      mcpServers: {},
      settingSources,
      ...(options?.sessionId ? { resume: options.sessionId } : {}),
      ...(retentionReplay ? { forkSession: true, maxTurns: 1, maxBudgetUsd: 2 } : {}),
      ...(additionalDirectories.length ? { additionalDirectories } : {}),
      ...(settings
        ? {
            settings: isAbsolute(settings)
              ? settings
              : settings.startsWith('{')
                ? settings
                : resolve(options?.workingDirectory ?? process.cwd(), settings),
          }
        : {}),
      ...(!readOnly || Object.keys(operator.extraArgs).length > 0
        ? {
            extraArgs: {
              ...operator.extraArgs,
              ...(isolated ? { 'no-chrome': null, 'disable-slash-commands': null } : readOnly ? {} : { chrome: null }),
              ...(mcpResolution || launch
                ? { 'mcp-config': writeInvocationMcpConfigFile({ mcpServers }, options?.callbackEnv) }
                : {}),
            },
          }
        : {}),
    },
  };
}
