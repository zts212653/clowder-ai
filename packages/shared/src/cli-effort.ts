import type { CatProvider } from './types/cat.js';

export const CLI_EFFORT_VALUES = ['low', 'medium', 'high', 'max', 'xhigh', 'ultra'] as const;
/** Maintained cross-client presets used by thread overrides and Hub suggestions. */
export type CliEffortPreset = (typeof CLI_EFFORT_VALUES)[number];
/** Canonical non-empty provider-native value persisted on a member. */
export type CliEffortValue = string;
export type CliEffortProvider = 'anthropic' | 'openai' | 'kimi' | 'google' | 'antigravity';
export type CliEffortPatchValue = CliEffortPreset | null;
export type CliEffortOverrideSource = 'thread_override' | 'inherited';
export type CliEffortOverrideCompatibility = 'compatible' | 'incompatible';

export interface CliEffortOverrideResolution {
  effective: CliEffortValue;
  source: CliEffortOverrideSource;
  compatibility: CliEffortOverrideCompatibility;
}

const CLI_EFFORT_OPTIONS_BY_PROVIDER: Record<CliEffortProvider, readonly CliEffortPreset[]> = {
  anthropic: ['low', 'medium', 'high', 'max'],
  openai: ['low', 'medium', 'high', 'xhigh'],
  // Fallback for effort-capable Kimi models; gated per-model below — only the
  // k3 family declares support_efforts (low/high/max, no medium). Boolean-thinking
  // Kimi models (kimi-for-coding, k2.x) get null from getCliEffortOptionsForProvider.
  kimi: ['low', 'high', 'max'],
  google: ['low', 'medium', 'high'],
  antigravity: ['low', 'medium', 'high'],
};

const GOOGLE_XHIGH_EFFORT_OPTIONS: readonly CliEffortPreset[] = ['low', 'medium', 'high', 'xhigh'];
const GOOGLE_PRO_EFFORT_OPTIONS: readonly CliEffortPreset[] = ['low', 'high'];

const OPENAI_MAX_EFFORT_OPTIONS: readonly CliEffortPreset[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const OPENAI_MAX_ULTRA_EFFORT_OPTIONS: readonly CliEffortPreset[] = [...OPENAI_MAX_EFFORT_OPTIONS, 'ultra'];
const OPENAI_MAX_MODELS = new Set(['gpt-5.6-luna', 'gpt-6-luna']);
const OPENAI_MAX_ULTRA_MODELS = new Set(['gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-astra', 'gpt-6-sol']);

/** How a member's ACP client is launched, as the Host spawns it (the member's raw `acp` section). */
export interface AcpClientLaunch {
  command?: string | null;
  startupArgs?: readonly string[] | null;
}

// MiniMax Code's ACP server advertises a "Thinking effort" session option only for models whose
// mcode config declares thinking.effortOptions — 0.8.8 ships five tiers plus its own `default`
// sentinel for exactly these two models. Other ACP clients (Trae, CodeBuddy, …) run the same models
// without that option, so a member has the tiers only when it launches MiniMax Code itself. The
// agent stays the authority: a tier the live session does not advertise is never written to it.
const MCODE_EFFORT_TIERS: readonly CliEffortPreset[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const MCODE_EFFORT_MODELS = new Set(['minimax-m4', 'minimax-m3.1-flash']);

const MCODE_LAUNCHER = /^mcode(?:\.(?:cmd|exe|ps1|js|cjs|mjs))?$/;
const SCRIPT_RUNNER = /^node(?:\.exe)?$/;
const MCODE_CLI = /^cli\.(?:js|mjs|cjs)$/;
const MCODE_PACKAGE = /(?:^|\/)@minimax-ai\/code\//;
// Node options whose separate value is itself a module path: that value is never the executed script.
const NODE_PATH_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader']);

/** Lower-cased path with `/` separators, so a Windows launcher matches the same way as a POSIX one. */
function normalizedPath(token: string): string {
  return token.trim().replaceAll('\\', '/').toLowerCase();
}
function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** What a launch executes: the command itself, or for `node [options] <script> [args]` that script and its args. */
function executedScript(
  command: string,
  args: readonly unknown[],
): { script: string; args: readonly unknown[] } | undefined {
  const entry = normalizedPath(command);
  if (!SCRIPT_RUNNER.test(baseName(entry))) return { script: entry, args };
  let expectsValue = false;
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (typeof token !== 'string' || !token.trim()) continue;
    if (expectsValue) {
      expectsValue = false;
      continue;
    }
    if (NODE_PATH_OPTIONS.has(token)) {
      expectsValue = true;
      continue;
    }
    if (token.startsWith('-')) continue;
    return { script: normalizedPath(token), args: args.slice(index + 1) };
  }
  return undefined;
}

/**
 * True when the launch runs MiniMax Code's ACP server: what it executes is the `mcode` launcher
 * (0.8.8 `bin.mcode`, including the Windows shims) or the packaged `@minimax-ai/code` cli.js, run
 * directly or as the script of a Node runner, and the `acp` subcommand follows that entry.
 * Arguments never stand in for the entry: `--workspace /tmp/mcode` on another client, or another
 * script that merely passes the mcode cli as an option value, stay what they are.
 */
function isMcodeAcpLaunch(launch: AcpClientLaunch | null | undefined): boolean {
  const command = launch?.command?.trim();
  if (!command) return false;
  const executed = executedScript(command, launch?.startupArgs ?? []);
  if (!executed) return false;
  const file = baseName(executed.script);
  const isMcode = MCODE_LAUNCHER.test(file) || (MCODE_CLI.test(file) && MCODE_PACKAGE.test(executed.script));
  return isMcode && executed.args.includes('acp');
}

function getMcodeEffortTiers(model: string | null | undefined): readonly CliEffortPreset[] | null {
  // A `#variant` suffix (e.g. `MiniMax-M3#none-thinking`) selects a thinking mode, not another model.
  const modelId = normalizeModelSlug(model)?.split('#')[0];
  return modelId && MCODE_EFFORT_MODELS.has(modelId) ? MCODE_EFFORT_TIERS : null;
}

const CLI_EFFORT_DEFAULT_BY_PROVIDER: Record<CliEffortProvider, CliEffortPreset> = {
  anthropic: 'max',
  openai: 'xhigh',
  kimi: 'high',
  google: 'high',
  antigravity: 'high',
};

function isCliEffortProvider(provider: string): provider is CliEffortProvider {
  return (
    provider === 'anthropic' ||
    provider === 'openai' ||
    provider === 'kimi' ||
    provider === 'google' ||
    provider === 'antigravity'
  );
}

export function normalizeModelSlug(model: string | null | undefined): string | null {
  const raw = model?.trim().toLowerCase().split('/').filter(Boolean).at(-1) ?? null;
  if (!raw) return null;
  const displayMatch = raw.match(/^(gemini\s+[0-9.]+(?:\s+[a-z0-9]+)+?)(?:\s*\((low|medium|high|xhigh|max)\))?$/);
  if (displayMatch) {
    const slug = displayMatch[1].trim().replace(/\s+/g, '-');
    return displayMatch[2] ? `${slug}-${displayMatch[2]}` : slug;
  }
  return raw;
}

function getGoogleEffortOptions(model: string | null | undefined): readonly CliEffortPreset[] | null {
  const modelId = normalizeModelSlug(model);
  if (!modelId) return CLI_EFFORT_OPTIONS_BY_PROVIDER.google;
  const base = modelId.replace(/-(?:low|medium|high|xhigh|max)$/, '');
  if (base.startsWith('gemini-4-hydrogen') || base.startsWith('gemini-4-neon')) return GOOGLE_XHIGH_EFFORT_OPTIONS;
  if (base.startsWith('gemini-3.1-pro')) return GOOGLE_PRO_EFFORT_OPTIONS;
  if (
    base.startsWith('gemini-4-carbon') ||
    base.startsWith('gemini-4-argon') ||
    /^gemini-3\.(?:5|6|7|8)-flash(?:-|$)/.test(base)
  ) {
    return CLI_EFFORT_OPTIONS_BY_PROVIDER.google;
  }
  return null;
}

/**
 * Extract the explicit effort tier encoded in a Google/AGY model selector
 * (e.g. `gemini-4-neon-xhigh` or `Gemini 4 Neon (XHigh)` → `'xhigh'`),
 * validated against that model's supported effort tiers.
 */
export function inferGoogleModelEffort(model: string | null | undefined): CliEffortPreset | null {
  const modelId = normalizeModelSlug(model);
  if (!modelId) return null;
  const suffix = modelId.match(/-(low|medium|high|xhigh|max)$/)?.[1] as CliEffortPreset | undefined;
  if (!suffix) return null;
  const options = getGoogleEffortOptions(modelId);
  return options?.includes(suffix) ? suffix : null;
}

function getOpenAiEffortOptions(model: string | null | undefined): readonly CliEffortPreset[] {
  const modelId = normalizeModelSlug(model);
  if (modelId && OPENAI_MAX_ULTRA_MODELS.has(modelId)) return OPENAI_MAX_ULTRA_EFFORT_OPTIONS;
  if (modelId && OPENAI_MAX_MODELS.has(modelId)) return OPENAI_MAX_EFFORT_OPTIONS;
  return CLI_EFFORT_OPTIONS_BY_PROVIDER.openai;
}

/**
 * Only the Kimi k3 family declares support_efforts in kimi-code config.toml
 * (low/high/max). kimi-for-coding and k2.x models are boolean-thinking and
 * expose no effort tiers.
 */
function isKimiEffortCapableModel(model: string | null | undefined): boolean {
  const modelId = normalizeModelSlug(model);
  return modelId ? /^k3(?:-|$)/.test(modelId) : false;
}

export function getCliEffortOptionsForProvider(
  provider: CatProvider | string,
  model?: string | null,
  acpLaunch?: AcpClientLaunch | null,
): readonly CliEffortPreset[] | null {
  // An ACP member's capability depends on which client it launches; an unknown launch offers nothing.
  if (provider === 'acp') return isMcodeAcpLaunch(acpLaunch) ? getMcodeEffortTiers(model) : null;
  if (!isCliEffortProvider(provider)) return null;
  if (provider === 'openai') return getOpenAiEffortOptions(model);
  if (provider === 'kimi') return isKimiEffortCapableModel(model) ? CLI_EFFORT_OPTIONS_BY_PROVIDER.kimi : null;
  if (provider === 'google' || provider === 'antigravity') return getGoogleEffortOptions(model);
  return CLI_EFFORT_OPTIONS_BY_PROVIDER[provider];
}

const effortFromModel: Partial<Record<CliEffortProvider, typeof inferGoogleModelEffort>> = {
  google: inferGoogleModelEffort,
  antigravity: inferGoogleModelEffort,
};

export function getDefaultCliEffortForProvider(
  provider: CatProvider | string,
  model?: string | null,
): CliEffortPreset | null {
  if (!isCliEffortProvider(provider)) return null;
  return effortFromModel[provider]?.(model) ?? CLI_EFFORT_DEFAULT_BY_PROVIDER[provider];
}

export function isValidCliEffortForProvider(
  provider: CatProvider | string,
  effort: string | null | undefined,
  model?: string | null,
): effort is CliEffortPreset {
  if (!effort) return false;
  // Value legality is a per-model fact: it judges overrides a member already carries. Whether a member
  // offers the option at all additionally depends on its launch (see getCliEffortOptionsForProvider).
  const options = provider === 'acp' ? getMcodeEffortTiers(model) : getCliEffortOptionsForProvider(provider, model);
  return options ? options.includes(effort as CliEffortPreset) : false;
}

export function normalizeCliEffortForProvider(
  provider: CatProvider | string,
  effort: string | null | undefined,
  model?: string | null,
): CliEffortValue | null {
  if (!isCliEffortProvider(provider)) return null;
  const nativeValue = effort?.trim();
  if (nativeValue) {
    if (provider === 'google' || provider === 'antigravity') {
      return isValidCliEffortForProvider(provider, nativeValue, model) ? nativeValue : null;
    }
    return nativeValue;
  }
  return CLI_EFFORT_DEFAULT_BY_PROVIDER[provider];
}

/**
 * Project a raw thread override against the invocation's effective model.
 * The raw value remains stored even while temporarily incompatible.
 */
export function resolveCliEffortOverride(
  provider: CatProvider | string,
  model: string | null | undefined,
  inherited: CliEffortValue,
  override: CliEffortPreset | null | undefined,
): CliEffortOverrideResolution {
  if (!override) {
    return { effective: inherited, source: 'inherited', compatibility: 'compatible' };
  }
  if (!isValidCliEffortForProvider(provider, override, model)) {
    return { effective: inherited, source: 'inherited', compatibility: 'incompatible' };
  }
  return { effective: override, source: 'thread_override', compatibility: 'compatible' };
}
