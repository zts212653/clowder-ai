import type { CatProvider } from './types/cat.js';
import type { ThreadMemberNextEffort } from './types/thread-effort.js';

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
  // Full Claude ladder; getAnthropicEffortOptions() drops xhigh for the models that predate it.
  anthropic: ['low', 'medium', 'high', 'xhigh', 'max'],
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

const ANTHROPIC_PRE_XHIGH_EFFORT_OPTIONS: readonly CliEffortPreset[] = ['low', 'medium', 'high', 'max'];

/**
 * `xhigh` arrived with Opus 4.7 (Opus 4.6, Sonnet 4.6 and everything older stop at low/medium/high/max);
 * Sonnet and Haiku have it from 5, Fable and Mythos always. An id we cannot place (an alias such as
 * `opus`, a provider-routed name) keeps xhigh: Claude Code itself downgrades a level the selected model lacks.
 */
function anthropicModelPredatesXhigh(modelId: string | null): boolean {
  const match = modelId?.match(/^claude-(opus|sonnet|haiku)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (!match) return false;
  const major = Number(match[2]);
  const minor = Number(match[3] ?? 0);
  if (match[1] === 'opus') return major < 4 || (major === 4 && minor < 7);
  return major < 5;
}

function getAnthropicEffortOptions(model: string | null | undefined): readonly CliEffortPreset[] {
  return anthropicModelPredatesXhigh(normalizeModelSlug(model))
    ? ANTHROPIC_PRE_XHIGH_EFFORT_OPTIONS
    : CLI_EFFORT_OPTIONS_BY_PROVIDER.anthropic;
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
): readonly CliEffortPreset[] | null {
  if (!isCliEffortProvider(provider)) return null;
  if (provider === 'anthropic') return getAnthropicEffortOptions(model);
  if (provider === 'openai') return getOpenAiEffortOptions(model);
  if (provider === 'kimi') return isKimiEffortCapableModel(model) ? CLI_EFFORT_OPTIONS_BY_PROVIDER.kimi : null;
  if (provider === 'google' || provider === 'antigravity') return getGoogleEffortOptions(model);
  return CLI_EFFORT_OPTIONS_BY_PROVIDER[provider];
}

/**
 * F262 Phase C: the levels a cat may pick for its own next turn. `max` stays a human-only choice.
 */
export const SELF_EFFORT_CHOICES = ['low', 'medium', 'high', 'xhigh'] as const satisfies readonly CliEffortPreset[];
export type SelfEffortChoice = (typeof SELF_EFFORT_CHOICES)[number];

/**
 * Trial models for cat-set next-turn effort. Changing --effort between resumed `claude` runs keeps the
 * prompt cache only where Claude Code reports `per_turn_effort_active` (docs/evidence/2026-11-24-f262-self-effort-spike):
 * Sonnet 5.5, Opus 5.5, Fable 5.2, Haiku 5.5. Opus 5, 4.8, 4.7, Sonnet 5 and 4.6 rewrite the whole prefix.
 * The trial opens only the first two; add a model here only after re-running scripts/cache_probe.py on it.
 */
const SELF_EFFORT_TRIAL_MODELS: ReadonlySet<string> = new Set(['claude-sonnet-5-5', 'claude-opus-5-5']);

/**
 * The effort levels a cat may set on itself for this provider/model, or null when the model is not on the
 * trial list (unknown ids and aliases fail closed). A trailing `[1m]`-style context suffix is ignored.
 */
export function getSelfEffortOptionsForProvider(
  provider: CatProvider | string,
  model?: string | null,
): readonly SelfEffortChoice[] | null {
  if (provider !== 'anthropic') return null;
  const modelId = normalizeModelSlug(model)?.replace(/\[[^\]]*\]$/, '') ?? null;
  if (!modelId || !SELF_EFFORT_TRIAL_MODELS.has(modelId)) return null;
  const modelOptions = getCliEffortOptionsForProvider(provider, model);
  if (!modelOptions) return null;
  return SELF_EFFORT_CHOICES.filter((choice) => modelOptions.includes(choice));
}

/** Longest reason a cat may attach to a self-set effort. */
export const SELF_EFFORT_WHY_MAX = 200;

/**
 * Validate a stored or incoming cat-set next effort. Anything that is not exactly `{effort: low..xhigh,
 * setAt: non-negative integer, why?: short string}` is rejected, so a corrupt sidecar value can never become a CLI argument.
 */
export function parseThreadMemberNextEffort(value: unknown): ThreadMemberNextEffort | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const { effort, setAt, why } = value as Record<string, unknown>;
  if (typeof effort !== 'string' || !(SELF_EFFORT_CHOICES as readonly string[]).includes(effort)) return undefined;
  if (typeof setAt !== 'number' || !Number.isInteger(setAt) || setAt < 0) return undefined;
  if (why !== undefined && (typeof why !== 'string' || why.length > SELF_EFFORT_WHY_MAX)) return undefined;
  return { effort: effort as SelfEffortChoice, setAt, ...(why !== undefined ? { why } : {}) };
}

export function getDefaultCliEffortForProvider(provider: CatProvider | string): CliEffortPreset | null {
  return isCliEffortProvider(provider) ? CLI_EFFORT_DEFAULT_BY_PROVIDER[provider] : null;
}

export function isValidCliEffortForProvider(
  provider: CatProvider | string,
  effort: string | null | undefined,
  model?: string | null,
): effort is CliEffortPreset {
  if (!effort) return false;
  const options = getCliEffortOptionsForProvider(provider, model);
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
