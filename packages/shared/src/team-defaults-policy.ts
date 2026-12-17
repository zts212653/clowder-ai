/**
 * Data-only default-team policy. The policy is supplied by a deployment, never baked
 * into the public defaults: without a valid policy every caller keeps its old behaviour.
 */
export interface TeamDefaultsModelTier {
  startsWith?: string;
  endsWith?: string;
  contains?: string;
  notStartsWith?: string;
  notEndsWith?: string;
  notContains?: string;
  preferContains?: string | readonly string[];
}

export interface TeamDefaultsPolicy {
  preferredClient?: string;
  uniqueModels?: boolean;
  modelTiers?: readonly TeamDefaultsModelTier[];
  fallbackExcludeContains?: readonly string[];
}

const TIER_PATTERNS = ['startsWith', 'endsWith', 'contains', 'notStartsWith', 'notEndsWith', 'notContains'] as const;

/** Matching is deliberately case-insensitive and trims every user supplied value. */
export function normalizeTeamDefaultsToken(value: string): string {
  return value.trim().toLowerCase();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(record: Record<string, unknown>, key: string): string | undefined | null {
  const value = record[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function optionalStringList(
  record: Record<string, unknown>,
  key: string,
  allowSingle: boolean,
): string[] | undefined | null {
  const value = record[key];
  if (value === undefined) return undefined;
  if (allowSingle && typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed === '' ? [] : [trimmed];
  }
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) return null;
  return value.flatMap((item) => {
    const trimmed = item.trim();
    return trimmed === '' ? [] : [trimmed];
  });
}

function parseTier(value: unknown): TeamDefaultsModelTier | undefined {
  if (!isRecord(value)) return undefined;
  const tier: TeamDefaultsModelTier = {};
  for (const key of TIER_PATTERNS) {
    const pattern = optionalText(value, key);
    if (pattern === null) return undefined;
    if (pattern !== undefined) tier[key] = pattern;
  }
  const prefer = optionalStringList(value, 'preferContains', true);
  if (prefer === null) return undefined;
  if (prefer?.length) tier.preferContains = prefer;
  return Object.keys(tier).length === 0 ? undefined : tier;
}

/**
 * Parse an untrusted policy value. Invalid input disables the policy instead of
 * crashing onboarding: callers fall back to the public defaults.
 */
export function parseTeamDefaultsPolicy(input: unknown): TeamDefaultsPolicy | undefined {
  if (!isRecord(input)) return undefined;
  const preferredClient = optionalText(input, 'preferredClient');
  if (preferredClient === null) return undefined;
  const uniqueModels = input.uniqueModels;
  if (uniqueModels !== undefined && typeof uniqueModels !== 'boolean') return undefined;
  const rawTiers = input.modelTiers;
  if (rawTiers !== undefined && !Array.isArray(rawTiers)) return undefined;
  const tiers: TeamDefaultsModelTier[] = [];
  for (const raw of rawTiers ?? []) {
    const tier = parseTier(raw);
    if (tier === undefined) return undefined;
    tiers.push(tier);
  }
  const fallbackExcludeContains = optionalStringList(input, 'fallbackExcludeContains', false);
  if (fallbackExcludeContains === null) return undefined;

  const policy: TeamDefaultsPolicy = {
    ...(preferredClient === undefined ? {} : { preferredClient }),
    ...(uniqueModels === undefined ? {} : { uniqueModels }),
    ...(tiers.length ? { modelTiers: tiers } : {}),
    ...(fallbackExcludeContains?.length ? { fallbackExcludeContains } : {}),
  };
  if (
    policy.preferredClient === undefined &&
    policy.modelTiers === undefined &&
    policy.fallbackExcludeContains === undefined
  )
    return undefined;
  return policy;
}

function dedupeModels(models: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of models) {
    if (typeof raw !== 'string') continue;
    const model = raw.trim();
    const key = model.toLowerCase();
    if (!model || seen.has(key)) continue;
    seen.add(key);
    result.push(model);
  }
  return result;
}

function tierMatches(tier: TeamDefaultsModelTier, model: string): boolean {
  const matches = (pattern: string | undefined, predicate: (value: string, expected: string) => boolean) =>
    pattern === undefined || predicate(model, normalizeTeamDefaultsToken(pattern));
  return (
    matches(tier.startsWith, (value, expected) => value.startsWith(expected)) &&
    matches(tier.endsWith, (value, expected) => value.endsWith(expected)) &&
    matches(tier.contains, (value, expected) => value.includes(expected)) &&
    matches(tier.notStartsWith, (value, expected) => !value.startsWith(expected)) &&
    matches(tier.notEndsWith, (value, expected) => !value.endsWith(expected)) &&
    matches(tier.notContains, (value, expected) => !value.includes(expected))
  );
}

function pickTierMatch(tier: TeamDefaultsModelTier, candidates: readonly string[]): string | undefined {
  const matches = candidates.filter((model) => tierMatches(tier, normalizeTeamDefaultsToken(model)));
  if (!matches.length) return undefined;
  const preferred = (
    tier.preferContains === undefined
      ? []
      : typeof tier.preferContains === 'string'
        ? [tier.preferContains]
        : [...tier.preferContains]
  )
    .map(normalizeTeamDefaultsToken)
    .filter(Boolean);
  const rank = (model: string) => {
    const lower = normalizeTeamDefaultsToken(model);
    const preferredScore = preferred.filter((token) => lower.includes(token)).length;
    // A longer matching identifier is the more specific choice; input order breaks ties.
    return { preferredScore, length: model.length };
  };
  return matches
    .map((model, index) => ({ model, index, ...rank(model) }))
    .sort(
      (left, right) =>
        right.preferredScore - left.preferredScore || right.length - left.length || left.index - right.index,
    )[0]?.model;
}

/**
 * Allocate up to `count` models in cat order. A tier cursor advances after each
 * match, so cats descend through the declared tiers; once the cursor passes the
 * last tier, unused matches are rescanned from the start before the exclusion
 * fallback. The input list itself is the runtime-probed catalog, so no model name
 * is ever invented or hardcoded here.
 */
export function allocateTeamModels(
  policy: TeamDefaultsPolicy | null | undefined,
  availableModels: readonly string[],
  count = 3,
): (string | undefined)[] {
  const models = dedupeModels(availableModels);
  const unique = policy?.uniqueModels !== false;
  const used = new Set<string>();
  const result: (string | undefined)[] = [];
  const excluded = (policy?.fallbackExcludeContains ?? []).map(normalizeTeamDefaultsToken).filter(Boolean);
  const tiers = policy?.modelTiers ?? [];
  // The tier cursor moves forward across cats so one tier with several variants
  // cannot starve the tiers declared after it.
  let nextTier = 0;
  for (let index = 0; index < count; index++) {
    const candidates = unique ? models.filter((model) => !used.has(model.toLowerCase())) : models;
    let chosen: string | undefined;
    for (let tierIndex = nextTier; tierIndex < tiers.length; tierIndex++) {
      const match = pickTierMatch(tiers[tierIndex], candidates);
      if (match === undefined) continue;
      chosen = match;
      nextTier = tierIndex + 1;
      break;
    }
    // Once the cursor is past the last tier, cats that still need a model may
    // take an unused tier match from the start before the exclusion fallback.
    if (chosen === undefined && nextTier >= tiers.length) {
      for (const tier of tiers) {
        const match = pickTierMatch(tier, candidates);
        if (match === undefined) continue;
        chosen = match;
        break;
      }
    }
    if (chosen === undefined) {
      const allowed = candidates.filter((model) => {
        const lower = normalizeTeamDefaultsToken(model);
        return !excluded.some((token) => lower.includes(token));
      });
      chosen = allowed[0] ?? candidates[0];
    }
    if (chosen === undefined) {
      result.push(undefined);
      continue;
    }
    used.add(chosen.toLowerCase());
    result.push(chosen);
  }
  return result;
}
