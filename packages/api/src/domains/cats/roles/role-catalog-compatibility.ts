import type { CatCafeConfig, ClientId } from '@cat-cafe/shared';
import {
  builtinAccountFamilyForClient,
  isBuiltinGptProIdentity,
  type NativeToolIdentity,
  nativeToolIdentityFor,
} from '@cat-cafe/shared';
import { LEGACY_GEMINI_CONSUMER_CAT_IDS, resolveAgyGeminiDefaultModel } from '../../../config/agy-gemini-models.js';
import { officialAgentBindings } from '../../plugin/declared/agent-adapter-official-clients.js';
import { isRecord, readStringArray, resolveVariantCatId } from './role-catalog-records.js';
import { resolveCatCarrier } from './role-projection.js';
import { normalizeMentionAlias } from './template-variant-backfill.js';

// Legacy catalogs used these client IDs as provider values.
const CLIENT_ID_VALUES = new Set(['anthropic', 'openai', 'google', 'kimi', 'antigravity', 'opencode', 'a2a']);

function isLegacyGeminiCliConfig(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const defaultArgs = value.defaultArgs;
  const hasNoDefaultArgs = defaultArgs === undefined ? true : Array.isArray(defaultArgs) && defaultArgs.length === 0;
  return value.command === 'gemini' && value.outputFormat === 'stream-json' && hasNoDefaultArgs;
}

function isLegacyGeminiAcpConfig(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const startupArgs = value.startupArgs;
  return value.command === 'gemini' && Array.isArray(startupArgs) && startupArgs.includes('--acp');
}

function isAgyPlainTextCliConfig(value: unknown): boolean {
  return isRecord(value) && value.command === 'agy' && value.outputFormat === 'plainText';
}

function migrateLegacyGeminiConsumerCarrier(
  variant: Record<string, unknown>,
  breedDefaultCatId: string | undefined,
): boolean {
  const clientId = typeof variant.clientId === 'string' ? variant.clientId : variant.provider;
  if (clientId !== 'google') return false;
  // An explicit Native selection or editor clear tombstone supersedes the one-time legacy migration.
  // Otherwise every read changes the Native model back to a display label or deletes a selected ACP transport.
  if (variant.agyProfile === null || (isRecord(variant.agyProfile) && variant.agyProfile.carrier === 'native'))
    return false;

  const resolvedCatId = typeof variant.catId === 'string' ? variant.catId : breedDefaultCatId;
  if (!resolvedCatId) return false;
  if (!LEGACY_GEMINI_CONSUMER_CAT_IDS.has(resolvedCatId)) return false;

  let dirty = false;
  if (isLegacyGeminiCliConfig(variant.cli)) {
    variant.cli = {
      ...variant.cli,
      command: 'agy',
      outputFormat: 'plainText',
    };
    dirty = true;
  }
  if (isLegacyGeminiAcpConfig(variant.acp)) {
    variant.acp = null;
    dirty = true;
  }
  const agyDefaultModel = isAgyPlainTextCliConfig(variant.cli)
    ? resolveAgyGeminiDefaultModel(resolvedCatId, variant.defaultModel)
    : undefined;
  if (agyDefaultModel && variant.defaultModel !== agyDefaultModel) {
    variant.defaultModel = agyDefaultModel;
    dirty = true;
  }
  return dirty;
}

const RETIRED_DOT_CAT_ID = 'gpt-dot';
const RETIRED_DOT_FALLBACK_MENTION = '@gpt-dot';

/**
 * F202 cutover: the old Host-owned Dot setup persisted a real cloud member in the runtime catalog.
 * Removing the writer is not enough: that byte would continue competing with gpt-pro for the
 * chatgpt cloud provider and keep the legacy @dot address occupied forever. Preserve the member's
 * presentation for historical messages, but make the stored identity unavailable and non-cloud.
 */
function retireLegacyDotRuntimeIdentity(catalog: CatCafeConfig): boolean {
  let dirty = false;
  let retiredLegacyIdentity = false;
  for (const breed of catalog.breeds as unknown as Record<string, unknown>[]) {
    const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
    for (const variant of variants) {
      if (resolveVariantCatId(breed, variant) !== RETIRED_DOT_CAT_ID) continue;
      const mentions = readStringArray(variant.mentionPatterns);
      const isLegacyExecutableShape =
        variant.clientId === 'openai' &&
        variant.provider === 'openai-chatgpt-pro' &&
        (variant.carrier === undefined || variant.carrier === 'app_server') &&
        mentions.some((mention) => normalizeMentionAlias(mention) === normalizeMentionAlias('@dot'));
      if (!isLegacyExecutableShape) continue;
      retiredLegacyIdentity = true;
      for (const executableField of ['provider', 'carrier', 'transport', 'cli', 'acp'] as const) {
        if (executableField in variant) {
          delete variant[executableField];
          dirty = true;
        }
      }
      if (variant.mcpSupport !== false) {
        variant.mcpSupport = false;
        dirty = true;
      }
      const survivingMentions = mentions.filter(
        (mention) => normalizeMentionAlias(mention) !== normalizeMentionAlias('@dot'),
      );
      const retiredMentions = survivingMentions.length > 0 ? survivingMentions : [RETIRED_DOT_FALLBACK_MENTION];
      if (JSON.stringify(variant.mentionPatterns) !== JSON.stringify(retiredMentions)) {
        variant.mentionPatterns = retiredMentions;
        dirty = true;
      }
    }
  }
  if (retiredLegacyIdentity && catalog.version === 2) {
    const roster = catalog.roster as unknown as Record<string, Record<string, unknown> | undefined>;
    const member = roster[RETIRED_DOT_CAT_ID];
    if (member && (member.available !== false || member.lead !== false)) {
      roster[RETIRED_DOT_CAT_ID] = { ...member, available: false, lead: false };
      dirty = true;
    }
  }
  return dirty;
}

/**
 * clowder-ai#340: Normalize legacy variant identities while preserving the catalog format.
 *   1. old `provider` (clientId value) → `clientId` (P5 field rename)
 *   2. old `ocProviderName` → `provider` (P5 field rename)
 *   3. old `providerProfileId` → `accountRef` (P5 field rename)
 *   4. drop legacy variants whose catId is now a standalone top-level breed
 *      (e.g. `ragdoll.variants[opus-47]` after opus-47 was promoted to its own breed) —
 *      otherwise toAllCatConfigs throws Duplicate catId on startup.
 *
 * `externalStandaloneBreedIds` lets the caller surface breed.ids from the template
 * even when the runtime catalog hasn't picked them up yet — without it, a legacy
 * catalog merged with a new-shape template still trips the duplicate-catId crash.
 *
 * Bootstrap creates an empty catalog; template breeds are used as a menu when adding members.
 */
export function migrateCatalogVariants(
  catalog: CatCafeConfig,
  externalStandaloneBreedIds?: ReadonlySet<string>,
): { catalog: CatCafeConfig; dirty: boolean } {
  let dirty = false;
  const next = structuredClone(catalog) as CatCafeConfig;

  if (retireLegacyDotRuntimeIdentity(next)) dirty = true;

  // Step 4 prep: union the catalog's own breed ids with any external ones (template)
  // so legacy variants are dropped even when the catalog itself hasn't grown the new breed yet.
  const standaloneBreedIds = new Set<string>(externalStandaloneBreedIds ?? []);
  for (const breed of next.breeds as unknown as Record<string, unknown>[]) {
    if (typeof breed.id === 'string') standaloneBreedIds.add(breed.id);
  }

  for (const breed of next.breeds as unknown as Record<string, unknown>[]) {
    const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
    for (const variant of variants) {
      // P5 step 1: old `provider` holding a ClientId value → `clientId`
      if (typeof variant.provider === 'string' && CLIENT_ID_VALUES.has(variant.provider)) {
        if (!variant.clientId) {
          variant.clientId = variant.provider;
          delete variant.provider;
          dirty = true;
        } else if (variant.clientId === variant.provider) {
          // Redundant provider (same as clientId). Only delete if ocProviderName
          // needs to take its place; otherwise keep it so template merge can't
          // leak a stale provider from the base config.
          if (typeof variant.ocProviderName === 'string') {
            delete variant.provider;
            dirty = true;
          }
        }
      }

      // P5 step 2: old `ocProviderName` → `provider`
      if (typeof variant.ocProviderName === 'string' && variant.provider === undefined) {
        variant.provider = variant.ocProviderName;
        delete variant.ocProviderName;
        dirty = true;
      }

      if (migrateLegacyGeminiConsumerCarrier(variant, typeof breed.catId === 'string' ? breed.catId : undefined)) {
        dirty = true;
      }

      // #2380: pre-#2267 catalogs saved agentProvider: null on non-ACP first-party members
      // because Host execution ran built-in non-ACP services directly. Migrate unflagged
      // legacy nulls to implicit official bindings while preserving explicit V2 opt-outs.
      if (variant.agentProvider === null && variant.agentProviderUnbound !== true) {
        const resolvedCatId = resolveVariantCatId(breed, variant);
        const carrier = resolveCatCarrier(variant as Parameters<typeof resolveCatCarrier>[0]);
        if (
          carrier !== 'acp' &&
          !(resolvedCatId && isBuiltinGptProIdentity(resolvedCatId)) &&
          typeof variant.clientId === 'string' &&
          officialAgentBindings.implicit(variant.clientId, carrier) !== undefined
        ) {
          delete variant.agentProvider;
          dirty = true;
        }
      }

      const client = builtinAccountFamilyForClient((variant.clientId ?? variant.provider) as ClientId);
      if (!client) continue;

      const existingAccountRef = typeof variant.accountRef === 'string' ? variant.accountRef.trim() : '';
      const legacyProfileId = typeof variant.providerProfileId === 'string' ? variant.providerProfileId.trim() : '';

      // P5 step 3: providerProfileId → accountRef
      if (legacyProfileId && !existingAccountRef) {
        variant.accountRef = legacyProfileId;
        delete variant.providerProfileId;
        dirty = true;
        continue;
      }
      if (legacyProfileId) {
        delete variant.providerProfileId;
        dirty = true;
      }

      // clowder-ai#340: Do NOT backfill accountRef for unbound runtime variants.
      // Runtime catalog entries are authoritative; missing accountRef stays missing
      // until the user explicitly binds one in the editor.
    }
  }

  // Step 4: drop legacy variants whose catId now belongs to a standalone top-level breed.
  // Triggered when a cat (e.g. opus-47) was previously a sub-variant of another breed
  // (ragdoll) and later got promoted to its own breed. Without this normalization,
  // toAllCatConfigs() throws Duplicate catId at startup once both forms coexist.
  for (const breed of next.breeds as unknown as Record<string, unknown>[]) {
    const breedId = typeof breed.id === 'string' ? breed.id : undefined;
    const breedDefaultCatId = typeof breed.catId === 'string' ? breed.catId : undefined;
    const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
    if (variants.length === 0) continue;
    const filtered = variants.filter((variant) => {
      const variantCatId = (typeof variant.catId === 'string' ? variant.catId : undefined) ?? breedDefaultCatId;
      if (!variantCatId) return true;
      // Keep variants whose catId matches their own breed's id (legitimate single-variant breed).
      if (variantCatId === breedId) return true;
      // Drop only when catId points to a *different* standalone top-level breed.
      return !standaloneBreedIds.has(variantCatId);
    });
    if (filtered.length !== variants.length) {
      breed.variants = filtered;
      dirty = true;
    }
  }

  return { catalog: next, dirty };
}

/** One-time migration: strip legacy `source` field from variants. Idempotent.
 *  Template and runtime catalog are independent data sources — source field is obsolete. */
export function stripLegacySourceField(catalog: CatCafeConfig): boolean {
  let dirty = false;
  for (const breed of catalog.breeds as unknown as Record<string, unknown>[]) {
    const variants = Array.isArray(breed.variants) ? (breed.variants as Record<string, unknown>[]) : [];
    for (const variant of variants) {
      if ('source' in variant) {
        delete variant.source;
        dirty = true;
      }
    }
  }
  return dirty;
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === 'string' ? value : undefined;
}

function replaceExactLegacyString(
  target: Record<string, unknown>,
  field: string,
  legacy: string,
  next: string,
): boolean {
  if (!next || next === legacy) return false;
  if (stringField(target, field) !== legacy) return false;
  target[field] = next;
  return true;
}

/** Rename only when both visible-name fields are still the old default. */
function replaceExactLegacyName(target: Record<string, unknown>, identity: NativeToolIdentity): boolean {
  const { name, legacy } = identity;
  // A missing variant displayName inherits the breed's potentially customized name.
  if (name === legacy.name || target.name !== legacy.name || target.displayName !== legacy.name) return false;
  target.name = name;
  target.displayName = name;
  return true;
}

function repairLegacyIdentityRecord(record: Record<string, unknown>, identity: NativeToolIdentity): boolean {
  let changed = replaceExactLegacyName(record, identity);
  changed = replaceExactLegacyString(record, 'nickname', identity.legacy.nickname, identity.nickname) || changed;
  changed = replaceExactLegacyString(record, 'avatar', identity.legacy.avatar, identity.avatar) || changed;
  changed =
    replaceExactLegacyString(record, 'roleDescription', identity.legacy.roleDescription, identity.roleDescription) ||
    changed;
  changed =
    replaceExactLegacyString(record, 'personality', identity.legacy.personality, identity.personality) || changed;
  changed =
    replaceExactLegacyString(record, 'teamStrengths', identity.legacy.teamStrengths, identity.teamStrengths) || changed;
  return changed;
}

/**
 * Repair native-tool members created before their cat identity existed.
 * Only exact legacy defaults are replaced, so a user's own edits are kept.
 * Idempotent: after the first successful pass every field no longer matches.
 */
export function repairLegacyNativeToolIdentities(catalog: { breeds?: Array<Record<string, unknown>> }): boolean {
  const identityForVariant = (variant: Record<string, unknown>) =>
    nativeToolIdentityFor({
      clientId: stringField(variant, 'clientId'),
      agentProvider: variant.agentProvider === null ? null : stringField(variant, 'agentProvider'),
      acp: variant.acp,
    });
  let changed = false;
  for (const breed of catalog.breeds ?? []) {
    const variants = Array.isArray(breed.variants) ? (breed.variants as Array<Record<string, unknown>>) : [];
    const defaultVariant = variants.find((variant) => variant.id === breed.defaultVariantId);
    const identity = defaultVariant && identityForVariant(defaultVariant);
    if (!identity) continue;
    const sameTool = variants.every(
      (variant) => variant === defaultVariant || identityForVariant(variant)?.key === identity.key,
    );
    // Variants can inherit breed fields and the default variant's personality.
    if (!sameTool) continue;
    changed = repairLegacyIdentityRecord(breed, identity) || changed;
    for (const variant of variants) {
      changed = repairLegacyIdentityRecord(variant, identity) || changed;
    }
  }
  return changed;
}
