import { type CliEffortPreset, catRegistry, resolveCliEffortOverride } from '@cat-cafe/shared';
import type { AgentServiceOptions } from '../domains/cats/services/types.js';
import { findGitBashPath } from '../utils/cli-spawn-win.js';
import { getCatEffort } from './cat-config-loader.js';
import { PROVIDER_BASE_URLS } from './provider-endpoint.js';

const IS_WINDOWS = process.platform === 'win32';

// F198: exported so other Claude carriers (e.g. ClaudeBgCarrierService) can
// reuse the single source of truth for profile mode routing.
export const ANTHROPIC_PROFILE_MODE_KEY = 'CAT_CAFE_ANTHROPIC_PROFILE_MODE';

// #883: Keys cleared in subscription mode to prevent proxy credentials leaking
// to api.anthropic.com. Exported so the post-accountEnv merge step and tests
// can reference the same authoritative list.
export const SUBSCRIPTION_MODE_DENY_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
] as const;
const ANTHROPIC_PROFILE_API_KEY = 'CAT_CAFE_ANTHROPIC_API_KEY';
const ANTHROPIC_PROFILE_BASE_URL = 'CAT_CAFE_ANTHROPIC_BASE_URL';
// F198: exported so ClaudeBgCarrierService and other carriers can reuse the
// same model-override env key (single source of truth).
export const ANTHROPIC_MODEL_OVERRIDE_KEY = 'CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE';

// F198: exported for reuse in resolveClaudeModelSelection consumers.
export function isKnownAnthropicModel(model: string): boolean {
  return model.startsWith('claude-');
}

/**
 * Resolve the effective Claude model + whether the `--model` flag should be
 * OMITTED at spawn time.
 *
 * Selection rules (single source of truth for Claude carriers — F198 codex
 * round-7 B-prime refactor):
 * 1. effectiveModel = callbackEnv[MODEL_OVERRIDE_KEY] || fallbackModel
 *    (per-invocation override beats constructor model)
 * 2. useEnvModelOverride = api_key mode AND model is non-Anthropic
 *    (e.g. glm-5 via api_key) — in this case the CLI's `--model` flag wins
 *    over ANTHROPIC_MODEL env, so we must omit `--model` and let env drive.
 *
 * Carriers should pass `effectiveModel` via `--model` only when
 * `useEnvModelOverride === false`. When `true`, env (ANTHROPIC_MODEL) is the
 * source of truth and the flag must be omitted to avoid silently overriding
 * the proxy-routed model.
 */
export function resolveClaudeModelSelection(
  callbackEnv: Record<string, string> | undefined,
  fallbackModel: string,
): { effectiveModel: string; useEnvModelOverride: boolean } {
  const effectiveModel = callbackEnv?.[ANTHROPIC_MODEL_OVERRIDE_KEY]?.trim() || fallbackModel;
  const isApiKeyMode = callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY] === 'api_key';
  const useEnvModelOverride = isApiKeyMode && !isKnownAnthropicModel(effectiveModel);
  return { effectiveModel, useEnvModelOverride };
}

/** Resolve the invocation effort once for every Claude carrier. */
export function resolveClaudeEffortLevel(
  catId: string,
  effectiveModel: string,
  override: CliEffortPreset | null | undefined,
  preferences?: AgentServiceOptions['executionPreferences'],
): string {
  const inherited = preferences?.effort ?? getCatEffort(catId, undefined, 'anthropic', effectiveModel);
  const nativeTool = preferences
    ? preferences.configurationSource === 'native_tool'
    : catRegistry.tryGet(catId)?.config.configurationSource === 'native_tool';
  if (!inherited && !override && nativeTool) return '';
  return resolveCliEffortOverride('anthropic', effectiveModel, inherited, override).effective;
}

/**
 * Build env overrides for spawning the `claude` CLI.
 *
 * F198: exported as the single source of truth for Claude carrier env logic.
 * ClaudeBgCarrierService reuses this instead of re-implementing 80% of the
 * rules — eliminates the round-by-round 补锅 pattern where new carriers
 * forget some production-tested invariant.
 *
 * Handles:
 * - CLAUDECODE / CLAUDE_CODE_ENTRYPOINT strip (entrypoint=cli invariant)
 * - Windows git bash path resolution
 * - subscription mode → strip all ANTHROPIC_* (avoid silent api_key billing)
 * - api_key mode → inject ANTHROPIC_API_KEY / BASE_URL / model override
 * - unknown third-party models → inject CLAUDE_CODE_MAX_CONTEXT_TOKENS from
 *   member config, because the CLI otherwise assumes its 200k default window
 */
export interface ClaudeEnvWindowOptions {
  /** Raw/native provider window owned by member config; never an effective session capacity. */
  contextNativeWindowTokens?: number | null;
}

function resolveClaudeNativeWindowTokens(windowOptions?: ClaudeEnvWindowOptions): number | undefined {
  const nativeWindowTokens = windowOptions?.contextNativeWindowTokens;
  return typeof nativeWindowTokens === 'number' && Number.isSafeInteger(nativeWindowTokens) && nativeWindowTokens > 0
    ? nativeWindowTokens
    : undefined;
}

export function buildClaudeEnvOverrides(
  callbackEnv?: Record<string, string>,
  windowOptions?: ClaudeEnvWindowOptions,
): Record<string, string | null> {
  const env: Record<string, string | null> = { ...(callbackEnv ?? {}) };

  env.CLAUDECODE = null;
  env.CLAUDE_CODE_ENTRYPOINT = null;

  if (IS_WINDOWS) {
    const gitBash = findGitBashPath();
    if (gitBash) {
      env.CLAUDE_CODE_GIT_BASH_PATH = gitBash;
    }
  }

  const mode = callbackEnv?.[ANTHROPIC_PROFILE_MODE_KEY];
  if (mode === 'api_key') {
    const apiKey = callbackEnv?.[ANTHROPIC_PROFILE_API_KEY]?.trim();
    const baseUrl =
      callbackEnv?.[ANTHROPIC_PROFILE_BASE_URL]?.trim() ||
      env.ANTHROPIC_BASE_URL?.trim() ||
      PROVIDER_BASE_URLS.anthropic;
    if (apiKey) env.ANTHROPIC_API_KEY = apiKey;
    // Resolved account templates are explicit; only absent tokens clear ambient
    // auth. Profile/proxy routing stays authoritative, then account templates,
    // then the official endpoint. Literal accountEnv still applies last.
    if (!env.ANTHROPIC_AUTH_TOKEN?.trim()) env.ANTHROPIC_AUTH_TOKEN = null;
    // Claude CLI appends /v1. Preserve configured gateways without doubling it.
    env.ANTHROPIC_BASE_URL = baseUrl.replace(/\/v1\/?$/, '');

    // Third-party Anthropic-compatible APIs (e.g. BigModel, MaaS) may expose
    // non-Anthropic model names such as glm-5. Claude CLI accepts those via
    // ANTHROPIC_MODEL, but ONLY when --model is omitted. Passing --model wins
    // over env-based aliases/defaults, so the provider layer must suppress the
    // flag for custom provider models.
    const modelOverride = callbackEnv?.[ANTHROPIC_MODEL_OVERRIDE_KEY]?.trim();
    const effectiveModel = modelOverride || undefined;
    if (effectiveModel && !isKnownAnthropicModel(effectiveModel)) {
      env.ANTHROPIC_MODEL = effectiveModel;

      // Plain custom IDs can use the member-owned native window. The CLI owns
      // recognized Claude IDs/aliases and [1m] spellings; leave those alone.
      // https://code.claude.com/docs/en/model-config#which-ids-claude_code_max_context_tokens-applies-to
      // Never feed a contracted effective/pinned window back into native configuration.
      const nativeWindowTokens = resolveClaudeNativeWindowTokens(windowOptions);
      const cliOwnedWindow = /claude-|^(?:default|best|fable|opus(?:plan)?|sonnet|haiku)$|\[1m\]/i.test(effectiveModel);
      if (nativeWindowTokens !== undefined && !cliOwnedWindow) {
        env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(nativeWindowTokens);
      }
    }
  } else if (mode === 'subscription') {
    // Subscription mode must not inherit shell-level Anthropic credentials.
    // Claude CLI should read auth from ~/.claude/settings.json instead.
    for (const key of SUBSCRIPTION_MODE_DENY_KEYS) env[key] = null;
  }
  return env;
}
