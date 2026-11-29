import { closeSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type {
  AgyProfileConfig,
  CatBreed,
  CatCafeConfig,
  CatCarrier,
  CatColor,
  CatVariant,
  CliConfig,
  ClientId,
  CoCreatorConfig,
  VoiceConfig,
} from '@cat-cafe/shared';
import { backgroundImageUrlSchema, createCatId } from '@cat-cafe/shared';
import { saveSpan } from '../utils/member-save-diagnostics.js';
import { planAgyAccountBinding } from './agy-account-binding.js';
import type { AgyQuotaOwnerOptions } from './agy-quota-identity.js';
import { clearBudgetCache } from './cat-budgets.js';
import { bootstrapCatCatalog, readCatCatalog, resolveCatCatalogPath } from './cat-catalog-store.js';
import type { AcpVariantConfig } from './cat-config-loader.js';
import { _resetCachedConfig, loadCatConfig, parseRawCatConfig, toAllCatConfigs } from './cat-config-loader.js';
import { clearVoiceCache } from './cat-voices.js';
import { assertClaudeMemberMutationReady, planClaudeAccountBinding } from './claude-account-binding.js';
import { coCreatorMentionInputSchema } from './co-creator-mention.js';
import {
  assertCodexMemberMutationReady,
  type CodexBindingSelection,
  planCodexAccountBinding,
} from './codex-account-binding.js';
import { readLocalAccountSelection } from './local-account-selection.js';
import { resolveProjectTemplatePath } from './project-template-path.js';
import { addTemplateVariantTombstone, type TemplateVariantTombstoneInput } from './template-variant-tombstones.js';
import { writeFileAtomic } from './write-file-atomic.js';

const runtimeCatMutationTails = new Map<string, Promise<void>>();

/** Serialize catalog mutations within this API process so retried first-run writes cannot lose a member. */
export async function withRuntimeCatMutationLock<T>(projectRoot: string, operation: () => T): Promise<T> {
  const previous = runtimeCatMutationTails.get(projectRoot) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  runtimeCatMutationTails.set(projectRoot, current);
  await saveSpan('catalog.queue', () => previous);
  let lockFd: number | undefined;
  const lockPath = `${resolveCatCatalogPath(projectRoot)}.lock`;
  try {
    mkdirSync(dirname(lockPath), { recursive: true });
    await saveSpan('catalog.file_lock', async () => {
      for (let attempt = 0; attempt < 300; attempt += 1) {
        try {
          lockFd = openSync(lockPath, 'wx');
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          try {
            if (Date.now() - statSync(lockPath).mtimeMs > 30_000) unlinkSync(lockPath);
          } catch {
            // The writer may have released the lock between stat and unlink.
          }
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      if (lockFd === undefined) throw new Error('Timed out waiting for runtime cat catalog lock');
    });
    return await saveSpan('catalog.write', operation);
  } finally {
    if (lockFd !== undefined) {
      closeSync(lockFd);
      try {
        unlinkSync(lockPath);
      } catch {
        // Best-effort release; stale locks are reclaimed above.
      }
    }
    release();
    if (runtimeCatMutationTails.get(projectRoot) === current) runtimeCatMutationTails.delete(projectRoot);
  }
}

export interface RuntimeCatInput {
  catId: string;
  creationReceipt?: CatVariant['creationReceipt'];
  breedId?: string;
  name: string;
  displayName: string;
  variantLabel?: string;
  nickname?: string;
  avatar: string;
  banner?: string;
  color: CatColor;
  mentionPatterns: string[];
  accountRef?: string;
  configurationSource?: 'native_tool' | 'managed_account';
  agentProvider?: string | null;
  roleDescription: string;
  personality?: string;
  teamStrengths?: string;
  caution?: string | null;
  restrictions?: string[];
  strengths?: string[];
  sessionChain?: boolean;
  clientId: ClientId;
  carrier: CatCarrier;
  defaultModel: string;
  executionApproval?: 'auto' | 'ask_user';
  mcpSupport: boolean;
  env?: Record<string, string>;
  /** F247 KD-17: cloud-only cats (Remote MCP) omit cli to skip local dispatch.
   * When cli is absent, mention routing queues the mention without spawning a CLI. */
  cli?: CliConfig;
  commandArgs?: string[];
  cliConfigArgs?: string[];
  /** clowder-ai#1208: explicit context window cap (tokens). undefined = Auto. */
  contextWindow?: number;
  voiceConfig?: VoiceConfig;
  /** clowder-ai#340 P5: Model provider name (renamed from ocProviderName). */
  provider?: string;
  /** F161: ACP transport config — presence triggers ACP transport instead of CLI. */
  acp?: AcpVariantConfig;
  agyProfile?: AgyProfileConfig;
}

export interface RuntimeCatUpdate {
  /** Move this member into an existing breed without changing its catId. */
  breedId?: string;
  name?: string;
  displayName?: string;
  variantLabel?: string | null;
  nickname?: string;
  avatar?: string;
  banner?: string | null;
  color?: CatColor;
  mentionPatterns?: string[];
  accountRef?: string | null;
  configurationSource?: 'native_tool' | 'managed_account' | null;
  agentProvider?: string | null;
  accountBindingMode?: 'follow' | 'override';
  roleDescription?: string;
  personality?: string;
  teamStrengths?: string;
  caution?: string | null;
  restrictions?: string[] | null;
  strengths?: string[];
  sessionChain?: boolean;
  clientId?: ClientId;
  carrier?: CatCarrier;
  defaultModel?: string;
  executionApproval?: 'auto' | 'ask_user';
  mcpSupport?: boolean;
  env?: Record<string, string> | null;
  /** F247 KD-17: cli null to remove (cloud-only mode), CliConfig to update, undefined to skip. */
  cli?: CliConfig | null;
  commandArgs?: string[];
  cliConfigArgs?: string[];
  /** clowder-ai#1208: explicit context window cap. null to remove, undefined to skip. */
  contextWindow?: number | null;
  voiceConfig?: VoiceConfig | null;
  /** clowder-ai#340 P5: Model provider name (renamed from ocProviderName). */
  provider?: string | null;
  available?: boolean;
  /** F161: ACP transport config — null to remove, undefined to skip. */
  acp?: AcpVariantConfig | null;
  agyProfile?: AgyProfileConfig | null;
}

export interface RuntimeCoCreatorUpdate {
  name?: string;
  nickname?: string | null;
  aliases?: string[];
  mentionPatterns?: string[];
  timeZone?: string;
  avatar?: string | null;
  color?: CatColor | null;
}

interface BreedVariantLocation {
  breedIndex: number;
  variantIndex: number;
  breed: CatBreed;
  variant: CatVariant;
  resolvedCatId: string;
  isDefaultVariant: boolean;
}

function normalizeMentionPatterns(_catId: string, mentionPatterns: readonly string[]): string[] {
  const values = mentionPatterns
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => (pattern.startsWith('@') ? pattern : `@${pattern}`));
  return Array.from(new Set(values));
}

function normalizeRestrictions(restrictions: readonly string[]): string[] {
  return Array.from(new Set(restrictions.map((item) => item.trim()).filter((item) => item.length > 0)));
}

function normalizeCoCreatorMentionPatterns(mentionPatterns: readonly string[]): string[] {
  const values = mentionPatterns
    .map((pattern) => pattern.trim())
    .filter((pattern) => pattern.length > 0)
    .map((pattern) => coCreatorMentionInputSchema.parse(pattern));
  return Array.from(new Set(values));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function findTemplateVariantTombstoneInput(projectRoot: string, catId: string): TemplateVariantTombstoneInput | null {
  let templateRaw: string;
  try {
    templateRaw = readFileSync(resolveProjectTemplatePath(projectRoot), 'utf-8');
  } catch {
    return null;
  }

  let templateJson: unknown;
  try {
    templateJson = JSON.parse(templateRaw);
  } catch {
    return null;
  }

  if (!isRecord(templateJson) || !Array.isArray(templateJson.breeds)) return null;
  for (const breedUnknown of templateJson.breeds) {
    if (!isRecord(breedUnknown)) continue;
    if (typeof breedUnknown.id !== 'string') continue;
    const breedCatId = typeof breedUnknown.catId === 'string' ? breedUnknown.catId : undefined;
    const variants = Array.isArray(breedUnknown.variants) ? breedUnknown.variants : [];
    for (const variantUnknown of variants) {
      if (!isRecord(variantUnknown)) continue;
      if (typeof variantUnknown.id !== 'string') continue;
      const resolvedCatId = typeof variantUnknown.catId === 'string' ? variantUnknown.catId : breedCatId;
      if (resolvedCatId !== catId) continue;
      return {
        breedId: breedUnknown.id,
        variantId: variantUnknown.id,
        catId: resolvedCatId,
      };
    }
  }
  return null;
}

function readOrBootstrapCatalog(projectRoot: string): CatCafeConfig {
  const templatePath = resolveProjectTemplatePath(projectRoot);
  bootstrapCatCatalog(projectRoot, templatePath);
  const catalog = readCatCatalog(projectRoot);
  if (!catalog) {
    throw new Error(`Runtime cat catalog missing at ${projectRoot}`);
  }
  return catalog;
}

function invalidateRuntimeCatalogCaches(): void {
  _resetCachedConfig();
  clearBudgetCache();
  clearVoiceCache();
}

function validatePersistedCatalog(projectRoot: string): CatCafeConfig {
  invalidateRuntimeCatalogCaches();
  return loadCatConfig(join(projectRoot, '.cat-cafe', 'cat-catalog.json'));
}

function assertUniqueMentionAliases(catalog: CatCafeConfig): void {
  const aliasHolders = new Map<string, string>();
  for (const [catId, config] of Object.entries(toAllCatConfigs(catalog))) {
    for (const mentionPattern of config.mentionPatterns) {
      const trimmed = mentionPattern.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      const holder = aliasHolders.get(key);
      if (holder && holder !== catId) {
        throw new Error(`mention alias "${trimmed}" is already used by cat "${holder}"`);
      }
      aliasHolders.set(key, catId);
    }
  }

  const coCreatorMentionPatterns = catalog.version === 2 ? (catalog.coCreator?.mentionPatterns ?? []) : [];
  for (const mentionPattern of coCreatorMentionPatterns) {
    const trimmed = mentionPattern.trim();
    if (!trimmed) continue;
    const holder = aliasHolders.get(trimmed.toLowerCase());
    if (holder) {
      throw new Error(`co-creator mention alias "${trimmed}" conflicts with cat "${holder}"`);
    }
  }
}

function writeAndValidateCatalog(projectRoot: string, catalog: unknown): CatCafeConfig {
  const candidate = catalog as CatCafeConfig;
  assertUniqueMentionAliases(candidate);
  const catalogPath = resolveCatCatalogPath(projectRoot);
  mkdirSync(dirname(catalogPath), { recursive: true });
  writeFileAtomic(catalogPath, `${JSON.stringify(candidate, null, 2)}\n`, {
    verify: (tempPath) => loadCatConfig(tempPath),
  });
  return validatePersistedCatalog(projectRoot);
}

function findBreedVariant(catalog: CatCafeConfig, catId: string): BreedVariantLocation | null {
  for (const [breedIndex, breed] of catalog.breeds.entries()) {
    for (const [variantIndex, variant] of breed.variants.entries()) {
      const resolvedCatId = variant.catId ?? breed.catId;
      if (resolvedCatId !== catId) continue;
      return {
        breedIndex,
        variantIndex,
        breed,
        variant,
        resolvedCatId,
        isDefaultVariant: variant.id === breed.defaultVariantId,
      };
    }
  }
  return null;
}

function createBreedFromInput(input: RuntimeCatInput): CatBreed {
  const variantId = `${input.catId}-default`;
  return {
    id: input.breedId?.trim() || input.catId,
    catId: createCatId(input.catId),
    name: input.name,
    displayName: input.displayName,
    ...(input.nickname != null && input.nickname.trim().length > 0 ? { nickname: input.nickname.trim() } : {}),
    avatar: input.avatar,
    color: input.color,
    mentionPatterns: normalizeMentionPatterns(input.catId, input.mentionPatterns),
    roleDescription: input.roleDescription,
    defaultVariantId: variantId,
    ...(input.sessionChain !== undefined ? { features: { sessionChain: input.sessionChain } } : {}),
    variants: [
      {
        id: variantId,
        ...(input.banner ? { banner: input.banner } : {}),
        clientId: input.clientId,
        ...(input.creationReceipt ? { creationReceipt: input.creationReceipt } : {}),
        ...(input.configurationSource ? { configurationSource: input.configurationSource } : {}),
        ...(input.agentProvider !== undefined ? { agentProvider: input.agentProvider } : {}),
        carrier: input.carrier,
        ...(input.variantLabel != null && input.variantLabel.trim().length > 0
          ? { variantLabel: input.variantLabel.trim() }
          : {}),
        defaultModel: input.defaultModel,
        ...(input.executionApproval ? { executionApproval: input.executionApproval } : {}),
        mcpSupport: input.mcpSupport,
        ...(input.env ? { env: { ...input.env } } : {}),
        // F247 KD-17: omit cli for cloud-only cats (Remote MCP, no local dispatch).
        ...(input.cli ? { cli: input.cli } : {}),
        ...(input.accountRef != null && input.accountRef.trim().length > 0
          ? { accountRef: input.accountRef.trim() }
          : {}),
        ...(input.commandArgs && input.commandArgs.length > 0 ? { commandArgs: input.commandArgs } : {}),
        ...(input.cliConfigArgs && input.cliConfigArgs.length > 0 ? { cliConfigArgs: input.cliConfigArgs } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.contextWindow != null ? { contextWindow: input.contextWindow } : {}),
        ...(input.voiceConfig !== undefined ? { voiceConfig: input.voiceConfig } : {}),
        ...(input.personality != null && input.personality.trim().length > 0 ? { personality: input.personality } : {}),
        ...(input.teamStrengths != null && input.teamStrengths.trim().length > 0
          ? { teamStrengths: input.teamStrengths.trim() }
          : {}),
        ...(input.caution !== undefined
          ? { caution: input.caution && input.caution.trim().length > 0 ? input.caution.trim() : null }
          : {}),
        ...(input.restrictions !== undefined ? { restrictions: normalizeRestrictions(input.restrictions) } : {}),
        ...(input.strengths ? { strengths: input.strengths } : {}),
        ...(input.acp ? { acp: input.acp } : {}),
        ...(input.agyProfile ? { agyProfile: input.agyProfile } : {}),
      },
    ],
  } as unknown as CatBreed;
}

function cloneCatalog(catalog: CatCafeConfig): Record<string, any> {
  return structuredClone(catalog) as Record<string, any>;
}

function buildDefaultRuntimeRosterEntry(
  catId: string,
  family: string,
  displayName: string,
  available: boolean,
): { family: string; roles: string[]; lead: false; available: boolean; evaluation: string } {
  return {
    family,
    roles: ['assistant'],
    lead: false,
    available,
    evaluation: `${displayName} runtime member`,
  };
}

export function readRuntimeCatCatalog(projectRoot: string): CatCafeConfig {
  return readOrBootstrapCatalog(projectRoot);
}

/** Account previews must not bootstrap or normalize the member owner as a read side effect. */
export function readRuntimeAccountMembers(projectRoot: string): CatCafeConfig {
  return parseRawCatConfig(readFileSync(resolveCatCatalogPath(projectRoot), 'utf8'));
}

/** One synchronous catalog commit for the complete confirmed selection, never a per-member PATCH loop. */
export async function bindRuntimeAgyAccounts(
  projectRoot: string,
  selection: CodexBindingSelection,
  previewToken: string,
  accountProjectRoot = projectRoot,
  options?: AgyQuotaOwnerOptions,
): Promise<CatCafeConfig> {
  const current = readRuntimeAccountMembers(projectRoot);
  const plan = await planAgyAccountBinding(accountProjectRoot, current, selection, options);
  // The builtin login check reads profile keychains; never write a catalog that changed meanwhile.
  if (!isDeepStrictEqual(current, readRuntimeAccountMembers(projectRoot)))
    throw new Error('Binding preview changed; please review it again');
  return commitRuntimeLocalAccountBinding(projectRoot, current, selection, previewToken, 'google', plan);
}
export async function bindRuntimeClaudeAccounts(
  projectRoot: string,
  selection: CodexBindingSelection,
  previewToken: string,
  accountProjectRoot = projectRoot,
): Promise<CatCafeConfig> {
  const current = readRuntimeAccountMembers(projectRoot);
  const plan = await planClaudeAccountBinding(accountProjectRoot, current, selection);
  // A member edit may finish while Keychain is pending. Never write a stale catalog over it.
  if (!isDeepStrictEqual(current, readRuntimeAccountMembers(projectRoot)))
    throw new Error('Binding preview changed; please review it again');
  return commitRuntimeLocalAccountBinding(projectRoot, current, selection, previewToken, 'anthropic', plan);
}
export function bindRuntimeCodexAccounts(
  projectRoot: string,
  selection: CodexBindingSelection,
  previewToken: string,
  accountProjectRoot = projectRoot,
): CatCafeConfig {
  const current = readRuntimeAccountMembers(projectRoot);
  const plan = planCodexAccountBinding(accountProjectRoot, current, selection);
  return commitRuntimeLocalAccountBinding(projectRoot, current, selection, previewToken, 'openai', plan);
}

function commitRuntimeLocalAccountBinding(
  projectRoot: string,
  current: CatCafeConfig,
  selection: CodexBindingSelection,
  previewToken: string,
  client: 'openai' | 'anthropic' | 'google',
  plan: {
    previewToken: string;
    targets: readonly { catId: string }[];
    exceptions?: readonly { catId: string; canSwitch?: boolean }[];
  },
): CatCafeConfig {
  if (plan.previewToken !== previewToken) throw new Error('Binding preview changed; please review it again');
  const targets = new Set(plan.targets.map((target) => target.catId));
  const previous = readLocalAccountSelection(current, client);
  const selectedRef =
    selection.scope === 'local' ? selection.accountRef : readLocalAccountSelection(current, client).accountRef;
  const next = {
    ...current,
    ...(selectedRef
      ? {
          selectedAccountRefs: { ...current.selectedAccountRefs, [client]: selectedRef },
        }
      : {}),
    breeds: current.breeds.map((breed) => ({
      ...breed,
      variants: breed.variants.map((variant) => {
        const id = variant.catId ?? breed.catId ?? '';
        if (targets.has(id))
          return {
            ...variant,
            accountRef: selection.accountRef,
            accountBindingMode: selection.accountRef === selectedRef ? ('follow' as const) : ('override' as const),
          };
        if (selection.scope === 'local') {
          const member = previous.members.find((m) => m.id === id);
          if (member)
            return {
              ...variant,
              // Inactive members keep their effective ref but retain explicit intent for re-enable.
              accountBindingMode:
                member.bindingMode === 'follow' &&
                !plan.exceptions?.some((m) => m.catId === id && m.canSwitch === false)
                  ? ('follow' as const)
                  : ('override' as const),
            };
        }
        return variant;
      }),
    })),
  };
  return writeAndValidateCatalog(projectRoot, next);
}

export function createRuntimeCat(projectRoot: string, input: RuntimeCatInput): CatCafeConfig {
  if (input.banner !== undefined) backgroundImageUrlSchema.parse(input.banner);
  const catalog = cloneCatalog(readOrBootstrapCatalog(projectRoot));
  if (findBreedVariant(catalog as unknown as CatCafeConfig, input.catId)) {
    throw new Error(`Cat "${input.catId}" already exists in runtime catalog`);
  }
  const nextBreed = createBreedFromInput(input) as unknown as Record<string, any>;
  const targetBreedId = input.breedId?.trim();
  if (targetBreedId && targetBreedId !== input.catId) {
    const targetBreed = catalog.breeds.find((breed: { id: string }) => breed.id === targetBreedId);
    if (!targetBreed) throw new Error(`Unknown breedId "${targetBreedId}"; choose an existing breed`);
    const variant = nextBreed.variants[0];
    if (targetBreed.variants.some((member: { id: string }) => member.id === variant.id)) {
      throw new Error(`Variant "${variant.id}" already exists in breed "${targetBreedId}"`);
    }
    targetBreed.variants.push({
      ...variant,
      catId: input.catId,
      relationshipKey: input.catId,
      name: input.name,
      displayName: input.displayName,
      nickname: input.nickname?.trim() || null,
      avatar: input.avatar,
      color: input.color,
      mentionPatterns: normalizeMentionPatterns(input.catId, input.mentionPatterns),
      roleDescription: input.roleDescription,
      ...(input.sessionChain !== undefined ? { sessionChain: input.sessionChain } : {}),
    });
  } else {
    if (catalog.breeds.some((breed: { id: string }) => breed.id === nextBreed.id)) {
      throw new Error(`Breed "${nextBreed.id}" already exists in runtime catalog`);
    }
    catalog.breeds = [...catalog.breeds, nextBreed];
  }
  if (catalog.version === 2) {
    catalog.roster = {
      ...catalog.roster,
      [input.catId]: buildDefaultRuntimeRosterEntry(input.catId, targetBreedId || input.catId, input.displayName, true),
    };
  }
  assertCodexMemberMutationReady(projectRoot, catalog as unknown as CatCafeConfig, input.catId);
  assertClaudeMemberMutationReady(projectRoot, catalog as unknown as CatCafeConfig, input.catId);
  return writeAndValidateCatalog(projectRoot, catalog);
}

export function updateRuntimeCat(projectRoot: string, catId: string, patch: RuntimeCatUpdate): CatCafeConfig {
  if (patch.banner != null) backgroundImageUrlSchema.parse(patch.banner);
  const catalog = cloneCatalog(readOrBootstrapCatalog(projectRoot));
  const previous = {
    cat: toAllCatConfigs(catalog as unknown as CatCafeConfig)[catId],
    available: catalog.version !== 2 || catalog.roster[catId]?.available !== false,
  };
  const located = findBreedVariant(catalog as unknown as CatCafeConfig, catId);
  if (!located) {
    throw new Error(`Cat "${catId}" not found in runtime catalog`);
  }

  const breed = catalog.breeds[located.breedIndex] as Record<string, any>;
  const variant = breed.variants[located.variantIndex] as Record<string, any>;
  const shouldWriteBreedIdentity = located.isDefaultVariant && breed.variants.length === 1;
  const bindingClient = (patch.clientId ?? variant.clientId) === 'anthropic' ? 'anthropic' : 'openai';
  const selectedAccountRef = readLocalAccountSelection(catalog as unknown as CatCafeConfig, bindingClient).accountRef;

  if (patch.name !== undefined) {
    if (shouldWriteBreedIdentity) {
      breed.name = patch.name;
      delete variant.name;
    } else {
      variant.name = patch.name;
    }
  }
  if (patch.nickname !== undefined) {
    const nickname = patch.nickname.trim();
    if (shouldWriteBreedIdentity) {
      if (nickname.length > 0) {
        breed.nickname = nickname;
      } else {
        delete breed.nickname;
      }
      delete variant.nickname;
    } else if (nickname.length > 0) {
      variant.nickname = nickname;
    } else {
      variant.nickname = null;
    }
  }
  if (patch.roleDescription !== undefined) {
    if (located.isDefaultVariant) {
      variant.roleDescription = patch.roleDescription;
    } else {
      variant.roleDescription = patch.roleDescription;
    }
  }

  if (patch.displayName !== undefined) {
    if (shouldWriteBreedIdentity) {
      breed.displayName = patch.displayName;
      delete variant.displayName;
    } else {
      // Multi-variant breed: keep name/displayName editing independent.
      // toAllCatConfigs resolves `name` as `variant.name ?? variant.displayName ?? breed.name`;
      // if we overwrite variant.displayName without a variant.name override,
      // the resolved name silently follows the new displayName (P2 finding on
      // clowder-ai#1090). Snapshot the currently-resolved name into variant.name
      // so a displayName-only patch cannot alter this member's resolved name.
      // Legacy variants that inherited name via variant.displayName fallback
      // keep that name explicitly on their first displayName edit.
      if (variant.name === undefined) {
        variant.name = variant.displayName ?? breed.name;
      }
      variant.displayName = patch.displayName;
    }
  }

  if (patch.variantLabel !== undefined) {
    if (patch.variantLabel && patch.variantLabel.trim().length > 0) {
      variant.variantLabel = patch.variantLabel.trim();
    } else {
      delete variant.variantLabel;
    }
  }

  if (patch.avatar !== undefined) {
    if (located.isDefaultVariant) {
      breed.avatar = patch.avatar;
      delete variant.avatar;
    } else {
      variant.avatar = patch.avatar;
    }
  }

  if (patch.banner !== undefined) {
    // Null is a durable removal, including a value inherited from the shipped template.
    variant.banner = patch.banner;
  }

  if (patch.color !== undefined) {
    if (located.isDefaultVariant) {
      breed.color = patch.color;
      delete variant.color;
    } else {
      variant.color = patch.color;
    }
  }

  if (patch.mentionPatterns !== undefined) {
    const normalized = normalizeMentionPatterns(catId, patch.mentionPatterns);
    if (located.isDefaultVariant) {
      breed.mentionPatterns = normalized;
      delete variant.mentionPatterns;
    } else {
      variant.mentionPatterns = normalized;
    }
  }

  if (patch.configurationSource !== undefined) {
    if (patch.configurationSource) variant.configurationSource = patch.configurationSource;
    else delete variant.configurationSource;
  }
  if (patch.agentProvider !== undefined) variant.agentProvider = patch.agentProvider;
  if (patch.personality !== undefined) {
    if (patch.personality && patch.personality.trim().length > 0) {
      variant.personality = patch.personality;
    } else {
      delete variant.personality;
    }
  }
  if (patch.teamStrengths !== undefined) {
    if (patch.teamStrengths && patch.teamStrengths.trim().length > 0) {
      variant.teamStrengths = patch.teamStrengths.trim();
    } else {
      delete variant.teamStrengths;
    }
  }
  if (patch.caution !== undefined) {
    variant.caution = patch.caution && patch.caution.trim().length > 0 ? patch.caution.trim() : null;
  }
  if (patch.restrictions !== undefined) {
    if (patch.restrictions === null) {
      delete variant.restrictions;
    } else {
      variant.restrictions = normalizeRestrictions(patch.restrictions);
    }
  }
  if (patch.strengths !== undefined) {
    if (patch.strengths.length > 0) {
      variant.strengths = patch.strengths;
    } else {
      delete variant.strengths;
    }
  }
  if (patch.sessionChain !== undefined) {
    if (located.isDefaultVariant) {
      variant.sessionChain = patch.sessionChain;
    } else {
      variant.sessionChain = patch.sessionChain;
    }
  }
  if (patch.clientId !== undefined) {
    if (patch.clientId !== variant.clientId) delete variant.accountBindingMode;
    variant.clientId = patch.clientId;
  }
  if (patch.carrier !== undefined) {
    variant.carrier = patch.carrier;
    // Access-mode compatibility exists only at read time. Any write converges
    // the catalog to the canonical top-level field.
    delete variant.transport;
    if (variant.cli && typeof variant.cli === 'object') delete variant.cli.carrier;
  }
  if (patch.defaultModel !== undefined) variant.defaultModel = patch.defaultModel;
  if (patch.executionApproval !== undefined) variant.executionApproval = patch.executionApproval;
  if (patch.mcpSupport !== undefined) variant.mcpSupport = patch.mcpSupport;
  if (patch.env !== undefined) {
    if (patch.env === null) delete variant.env;
    else variant.env = { ...patch.env };
  }
  // F247 KD-17: patch.cli === null means remove (cloud-only mode); object means update.
  if (patch.cli !== undefined) {
    if (patch.cli === null) {
      delete variant.cli;
    } else {
      variant.cli = patch.cli;
    }
  }
  if (!['openai', 'anthropic'].includes(variant.clientId) || !variant.cli || catId === 'gpt-pro')
    delete variant.accountBindingMode;
  if (patch.accountRef !== undefined) {
    if (patch.accountRef && patch.accountRef.trim().length > 0) {
      variant.accountRef = patch.accountRef.trim();
      if (['openai', 'anthropic'].includes(variant.clientId) && variant.cli && catId !== 'gpt-pro')
        variant.accountBindingMode = selectedAccountRef === variant.accountRef ? 'follow' : 'override';
    } else {
      delete variant.accountRef;
      delete variant.accountBindingMode;
    }
  }
  if (patch.accountBindingMode !== undefined) {
    if (!['openai', 'anthropic'].includes(variant.clientId) || !variant.cli || catId === 'gpt-pro')
      throw new Error('跟随账号仅适用于本地 Codex / Claude');
    const selected = selectedAccountRef;
    if (patch.accountBindingMode === 'follow') {
      if (
        !selected ||
        (patch.accountRef ?? variant.accountRef ?? (bindingClient === 'anthropic' ? 'claude' : 'codex')) !== selected
      )
        throw new Error('请先在账号页选定正在用的账号，再恢复跟随');
      catalog.selectedAccountRefs = { ...catalog.selectedAccountRefs, [bindingClient]: selected };
      variant.accountRef = selected;
    }
    variant.accountBindingMode =
      (patch.accountRef ?? variant.accountRef ?? (bindingClient === 'anthropic' ? 'claude' : 'codex')) === selected
        ? 'follow'
        : patch.accountBindingMode;
  }
  const inheritsSelectedAccount =
    patch.available === true &&
    patch.accountRef === undefined &&
    patch.accountBindingMode === undefined &&
    variant.accountBindingMode === 'follow' &&
    ['openai', 'anthropic'].includes(variant.clientId) &&
    variant.cli &&
    catId !== 'gpt-pro' &&
    Boolean(selectedAccountRef);
  if (inheritsSelectedAccount) variant.accountRef = selectedAccountRef;
  if (patch.contextWindow !== undefined) {
    if (patch.contextWindow != null) {
      variant.contextWindow = patch.contextWindow;
    } else {
      delete variant.contextWindow;
    }
  }
  if (patch.voiceConfig !== undefined) {
    if (patch.voiceConfig) {
      variant.voiceConfig = patch.voiceConfig;
    } else {
      delete variant.voiceConfig;
    }
  }
  if (patch.commandArgs !== undefined) {
    if (patch.commandArgs.length > 0) {
      variant.commandArgs = patch.commandArgs;
    } else {
      delete variant.commandArgs;
    }
  }
  if (patch.cliConfigArgs !== undefined) {
    if (patch.cliConfigArgs.length > 0) {
      variant.cliConfigArgs = patch.cliConfigArgs;
    } else {
      delete variant.cliConfigArgs;
    }
  }
  if (patch.provider !== undefined) {
    if (patch.provider) {
      variant.provider = patch.provider;
    } else {
      delete variant.provider;
    }
  }
  // F161: ACP transport config — null removes it (revert to CLI transport).
  if (patch.agyProfile !== undefined) variant.agyProfile = patch.agyProfile;
  if (patch.acp !== undefined) {
    if (patch.acp) {
      (variant as Record<string, unknown>).acp = patch.acp;
    } else {
      (variant as Record<string, unknown>).acp = null;
    }
  }
  if (patch.available !== undefined && catalog.version === 2) {
    const existingEntry = catalog.roster[catId];
    catalog.roster = {
      ...catalog.roster,
      [catId]: existingEntry
        ? { ...existingEntry, available: patch.available }
        : buildDefaultRuntimeRosterEntry(
            catId,
            String(breed.id ?? catId),
            String(breed.displayName ?? breed.name ?? catId),
            patch.available,
          ),
    };
  }

  if (patch.breedId !== undefined && patch.breedId !== breed.id) {
    const targetBreed = catalog.breeds.find((candidate: { id: string }) => candidate.id === patch.breedId);
    if (!targetBreed) throw new Error(`Unknown breedId "${patch.breedId}"; choose an existing breed`);
    if (located.isDefaultVariant && breed.variants.length > 1) {
      throw new Error(`Cannot move default member "${catId}" from a multi-member breed`);
    }
    if (targetBreed.variants.some((member: { id: string }) => member.id === variant.id)) {
      throw new Error(`Variant "${variant.id}" already exists in breed "${patch.breedId}"`);
    }

    // A standalone cat stores its identity at breed level. Snapshot the resolved
    // member before moving so target-breed defaults cannot silently rename it or
    // replace its avatar, aliases, role, or session behavior.
    const resolved = toAllCatConfigs(catalog as unknown as CatCafeConfig)[catId];
    if (!resolved.relationshipKey) {
      throw new Error(`Cat "${catId}" has no relationshipKey; refusing breed move`);
    }
    const movingVariant = {
      ...variant,
      catId,
      relationshipKey: resolved.relationshipKey,
      name: resolved.name,
      displayName: resolved.displayName,
      nickname: resolved.nickname ?? null,
      avatar: resolved.avatar,
      color: resolved.color,
      mentionPatterns: [...resolved.mentionPatterns],
      roleDescription: resolved.roleDescription,
      personality: resolved.personality,
      teamStrengths: resolved.teamStrengths ?? '',
      caution: resolved.caution ?? null,
      restrictions: resolved.restrictions ?? [],
      sessionChain: resolved.sessionChain ?? true,
      ...((variant.sessionStrategy ?? breed.features?.sessionStrategy)
        ? { sessionStrategy: variant.sessionStrategy ?? breed.features.sessionStrategy }
        : {}),
    };
    breed.variants.splice(located.variantIndex, 1);
    if (breed.variants.length === 0) {
      catalog.breeds.splice(located.breedIndex, 1);
    }
    targetBreed.variants.push(movingVariant);
    if (catalog.version === 2) {
      const existingEntry = catalog.roster[catId];
      catalog.roster[catId] = existingEntry
        ? { ...existingEntry, family: patch.breedId }
        : buildDefaultRuntimeRosterEntry(catId, patch.breedId, resolved.displayName, true);
    }
  }

  assertCodexMemberMutationReady(
    projectRoot,
    catalog as unknown as CatCafeConfig,
    catId,
    previous,
    patch.available === true || patch.accountBindingMode !== undefined,
  );
  assertClaudeMemberMutationReady(
    projectRoot,
    catalog as unknown as CatCafeConfig,
    catId,
    previous,
    patch.available === true || patch.accountBindingMode !== undefined,
    inheritsSelectedAccount,
  );
  return writeAndValidateCatalog(projectRoot, catalog);
}

export function updateRuntimeCoCreator(projectRoot: string, patch: RuntimeCoCreatorUpdate): CatCafeConfig {
  const catalog = cloneCatalog(readOrBootstrapCatalog(projectRoot));
  if (catalog.version !== 2) {
    throw new Error('Owner config requires a version 2 runtime catalog');
  }

  const currentOwner = (catalog.coCreator ?? {
    name: 'co-creator',
    aliases: [],
    mentionPatterns: ['@co-creator', '@co-creator'],
  }) as CoCreatorConfig;

  const nextOwner: Record<string, unknown> = {
    ...currentOwner,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.aliases !== undefined
      ? {
          aliases: Array.from(new Set(patch.aliases.map((alias) => alias.trim()).filter((alias) => alias.length > 0))),
        }
      : {}),
    ...(patch.mentionPatterns !== undefined
      ? {
          mentionPatterns: normalizeCoCreatorMentionPatterns(patch.mentionPatterns),
        }
      : {}),
  };

  if (patch.nickname !== undefined) {
    if (patch.nickname?.trim()) nextOwner.nickname = patch.nickname.trim();
    else delete nextOwner.nickname;
    nextOwner.nicknameSource = 'user';
  }

  if (patch.timeZone !== undefined) {
    nextOwner.timeZone = patch.timeZone.trim();
  }

  if (patch.avatar !== undefined) {
    if (patch.avatar && patch.avatar.trim().length > 0) {
      nextOwner.avatar = patch.avatar.trim();
    } else {
      delete nextOwner.avatar;
    }
  }

  if (patch.color !== undefined) {
    if (patch.color) {
      nextOwner.color = patch.color;
    } else {
      delete nextOwner.color;
    }
  }

  const normalizedOwner: CoCreatorConfig = {
    name: String(nextOwner.name ?? currentOwner.name),
    ...(typeof nextOwner.nickname === 'string' ? { nickname: nextOwner.nickname } : {}),
    ...(nextOwner.nicknameSource === 'user' ? { nicknameSource: 'user' as const } : {}),
    aliases: Array.isArray(nextOwner.aliases) ? (nextOwner.aliases as string[]) : [...currentOwner.aliases],
    mentionPatterns: Array.isArray(nextOwner.mentionPatterns)
      ? (nextOwner.mentionPatterns as string[])
      : [...currentOwner.mentionPatterns],
    ...(typeof nextOwner.timeZone === 'string' ? { timeZone: nextOwner.timeZone } : {}),
    ...(typeof nextOwner.avatar === 'string' ? { avatar: nextOwner.avatar } : {}),
    ...(nextOwner.color ? { color: nextOwner.color as CatColor } : {}),
  };

  catalog.coCreator = normalizedOwner;
  return writeAndValidateCatalog(projectRoot, catalog);
}

export function deleteRuntimeCat(projectRoot: string, catId: string): CatCafeConfig {
  const catalog = cloneCatalog(readOrBootstrapCatalog(projectRoot));
  const located = findBreedVariant(catalog as unknown as CatCafeConfig, catId);
  if (!located) {
    throw new Error(`Cat "${catId}" not found in runtime catalog`);
  }
  const templateVariantTombstoneInput = findTemplateVariantTombstoneInput(projectRoot, catId);
  const breed = catalog.breeds[located.breedIndex] as Record<string, any>;
  if (breed.variants.length === 1) {
    catalog.breeds = catalog.breeds.filter((_: unknown, index: number) => index !== located.breedIndex);
  } else {
    breed.variants = breed.variants.filter((_: unknown, index: number) => index !== located.variantIndex);
    if (located.isDefaultVariant) {
      breed.defaultVariantId = breed.variants[0]?.id ?? breed.defaultVariantId;
    }
  }

  if (catalog.version === 2 && catId in catalog.roster) {
    const nextRoster = { ...catalog.roster };
    delete nextRoster[catId];
    catalog.roster = nextRoster;
  }

  if (templateVariantTombstoneInput) {
    addTemplateVariantTombstone(catalog as Record<string, unknown>, templateVariantTombstoneInput);
  }

  return writeAndValidateCatalog(projectRoot, catalog);
}

export function refreshRuntimeCatCatalogCaches(): void {
  invalidateRuntimeCatalogCaches();
}
