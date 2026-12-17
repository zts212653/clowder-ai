/**
 * READ-ONLY legacy role reader.
 *
 * Reads an old storage root's `project/cat-template.json` and
 * `project/.cat-cafe/cat-catalog.json` (and root-level fallbacks) without ever
 * writing to the legacy root. Tolerates missing/corrupt files and several
 * historical shapes:
 *   - `breeds[].variants[]` (catId/variant.catId, defaultModel, clientId, cli.model)
 *   - `roleTemplates[]`
 *   - `roles[]`, `cats[]`, `legacyRoles[]`
 *
 * Presentation fields that the new catalog no longer understands (for example
 * `spawnInProjectRoot`) are reported in `deprecatedFields` and stripped from
 * the suggestion. Original system prompts and skill references are preserved.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type {
  LegacyModelMappingRecommendation,
  LegacyRoleSuggestion,
  LegacySourceRef,
} from './legacy-migration-types.js';

export interface LegacyRoleModelInput {
  legacyModel?: string;
  defaultModel?: string;
  modelMapping?: string | null;
}

export interface ReadLegacyRolesOptions {
  env?: Record<string, string | undefined>;
  projectRoot?: string;
  availableModels?: string[];
}

/** Stable built-in fallback used when the active slot catalog is not discoverable. */
export const DEFAULT_AVAILABLE_MODELS: readonly string[] = [
  'claude-opus-4-6',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
  'gpt-5.4',
  'gpt-5.3-codex',
  'gpt-5.6-sol',
  'gemini-3.1-pro',
  'gemini-3.8-flash',
  'zhipu/glm-5.2',
  'kimi-code/kimi-for-coding',
];

/** Presentation/legacy-only fields that must never reach the new catalog. */
export const DEPRECATED_ROLE_FIELDS: readonly string[] = [
  'spawnInProjectRoot',
  'spawn_in_project_root',
  'showInProjectRoot',
  'show_in_project_root',
  'hideInProjectRoot',
  'hide_in_project_root',
  'legacyDisplayName',
  'legacyAvatar',
  'legacyColor',
  'legacyVisibility',
  'legacyGroup',
  'legacyBadge',
  'legacyPresentation',
  'legacyShowInProjectRoot',
  'legacySpawnInProjectRoot',
];

const DEPRECATED_FIELD_SET = new Set(DEPRECATED_ROLE_FIELDS);

interface RawRoleRecord {
  legacyId: string;
  name: string;
  displayName?: string;
  nickname?: string;
  roleDescription: string;
  personality?: string;
  teamStrengths?: string;
  systemPrompt?: string;
  skills: string[];
  avatar?: string;
  color?: { primary: string; secondary: string };
  mentionPatterns?: string[];
  clientId?: string;
  carrier?: string;
  defaultModel?: string;
  legacyModel: string;
  deprecatedFields: string[];
}

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRec(value: unknown): Rec | undefined {
  return isRecord(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}

function trimmed(value: unknown): string | undefined {
  const s = str(value);
  return s === undefined ? undefined : s.trim();
}

function normalizedList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim().length > 0) out.push(item.trim());
    }
    return Array.from(new Set(out));
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    return Array.from(
      new Set(
        value
          .split(/[,\n，;；]/u)
          .map((part) => part.trim())
          .filter((part) => part.length > 0),
      ),
    );
  }
  return [];
}

function readColor(value: unknown): { primary: string; secondary: string } | undefined {
  const rec = asRec(value);
  if (!rec) return undefined;
  const primary = str(rec.primary);
  const secondary = str(rec.secondary);
  return primary && secondary ? { primary, secondary } : undefined;
}

function normalizeClientId(value: unknown): string | undefined {
  const s = trimmed(value);
  if (!s) return undefined;
  return s;
}

function readJson(path: string): { value: unknown } | { error: string } {
  try {
    if (!existsSync(path)) return { error: 'missing' };
    return { value: JSON.parse(readFileSync(path, 'utf8')) as unknown };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

function detectDeprecatedFields(...sources: Array<Rec | undefined>): string[] {
  const found = new Set<string>();
  for (const source of sources) {
    if (!source) continue;
    for (const key of Object.keys(source)) {
      if (DEPRECATED_FIELD_SET.has(key) || /^legacy[A-Z]/.test(key)) {
        if (key === 'legacyModel' || key === 'legacyId' || key === 'legacyRoles') continue;
        found.add(key);
      }
    }
  }
  return [...found].sort();
}

function extractSkills(...sources: Array<Rec | undefined>): string[] {
  const merged: string[] = [];
  for (const source of sources) {
    if (!source) continue;
    merged.push(
      ...normalizedList(source.skills),
      ...normalizedList(source.skillRefs),
      ...normalizedList(source.skillReferences),
      ...normalizedList(source.skill_references),
    );
  }
  return Array.from(new Set(merged));
}

function extractSystemPrompt(...sources: Array<Rec | undefined>): string | undefined {
  for (const source of sources) {
    if (!source) continue;
    for (const key of ['systemPrompt', 'system_prompt', 'prompt'] as const) {
      const value = source[key];
      if (typeof value === 'string' && value.length > 0) return value;
    }
  }
  return undefined;
}

function extractModel(...sources: Array<Rec | undefined>): string {
  for (const source of sources) {
    if (!source) continue;
    for (const key of ['legacyModel', 'defaultModel', 'model', 'modelName', 'model_name'] as const) {
      const value = trimmed(source[key]);
      if (value) return value;
    }
    const cli = asRec(source.cli);
    if (cli) {
      for (const key of ['model', 'defaultModel'] as const) {
        const value = trimmed(cli[key]);
        if (value) return value;
      }
    }
    const agy = asRec(source.agyProfile);
    if (agy) {
      const value = trimmed(agy.model);
      if (value) return value;
    }
  }
  return '';
}

function extractRoleFromRecord(
  entry: Rec,
  fallbackId: string | undefined,
  inherited?: { breed?: Rec; variant?: Rec },
): RawRoleRecord | null {
  const legacyId =
    trimmed(entry.catId) ??
    trimmed(entry.legacyId) ??
    trimmed(entry.id) ??
    (trimmed(entry.name) ? undefined : fallbackId) ??
    trimmed(entry.name);
  if (!legacyId) return null;
  const breed = inherited?.breed;
  const variant = inherited?.variant;
  const sources = [variant, entry, breed].filter(Boolean) as Rec[];
  const name =
    trimmed(entry.name) ??
    trimmed(variant?.name) ??
    trimmed(breed?.name) ??
    trimmed(entry.displayName) ??
    trimmed(entry.display_name) ??
    legacyId;
  const displayName =
    trimmed(entry.displayName) ??
    trimmed(entry.display_name) ??
    trimmed(variant?.displayName) ??
    trimmed(breed?.displayName) ??
    trimmed(entry.name) ??
    name;
  const nickname = trimmed(entry.nickname) ?? trimmed(variant?.nickname) ?? trimmed(breed?.nickname) ?? undefined;
  const roleDescription =
    extractSystemPrompt(entry) !== undefined
      ? (trimmed(entry.roleDescription) ?? trimmed(variant?.roleDescription) ?? trimmed(breed?.roleDescription) ?? '')
      : (trimmed(entry.roleDescription) ??
        trimmed(entry.description) ??
        trimmed(variant?.roleDescription) ??
        trimmed(breed?.roleDescription) ??
        '');
  const personality =
    trimmed(entry.personality) ?? trimmed(variant?.personality) ?? trimmed(breed?.personality) ?? undefined;
  const teamStrengths =
    trimmed(entry.teamStrengths) ??
    trimmed(entry.team_strengths) ??
    trimmed(variant?.teamStrengths) ??
    trimmed(breed?.teamStrengths) ??
    undefined;
  const skills = extractSkills(variant, entry, breed);
  const systemPrompt = extractSystemPrompt(variant, entry, breed);
  const avatar = trimmed(entry.avatar) ?? trimmed(variant?.avatar) ?? trimmed(breed?.avatar) ?? undefined;
  const color = readColor(entry.color) ?? readColor(variant?.color) ?? readColor(breed?.color) ?? undefined;
  const mentionPatternsRaw = entry.mentionPatterns ?? variant?.mentionPatterns ?? breed?.mentionPatterns;
  const mentionPatterns = Array.isArray(mentionPatternsRaw) ? normalizedList(mentionPatternsRaw) : undefined;
  const clientId =
    normalizeClientId(entry.clientId) ??
    normalizeClientId(variant?.clientId) ??
    normalizeClientId(breed?.clientId) ??
    normalizeClientId(entry.provider) ??
    normalizeClientId(variant?.provider);
  const carrier =
    normalizeClientId(entry.carrier) ?? normalizeClientId(variant?.carrier) ?? normalizeClientId(breed?.carrier);
  const defaultModel = extractModel(...sources);
  const legacyModel = extractModel(entry, variant, breed) || defaultModel;
  const deprecatedFields = detectDeprecatedFields(entry, variant, breed);
  return {
    legacyId,
    name,
    displayName,
    nickname,
    roleDescription,
    personality,
    teamStrengths,
    systemPrompt,
    skills,
    avatar,
    color,
    mentionPatterns: mentionPatterns && mentionPatterns.length > 0 ? mentionPatterns : undefined,
    clientId,
    carrier,
    defaultModel: defaultModel || undefined,
    legacyModel,
    deprecatedFields,
  };
}

function collectArrayEntries(file: Rec, key: 'roleTemplates' | 'roles' | 'cats' | 'legacyRoles'): RawRoleRecord[] {
  const array = file[key];
  if (!Array.isArray(array)) return [];
  const out: RawRoleRecord[] = [];
  for (const item of array) {
    const rec = asRec(item);
    if (!rec) continue;
    const role = extractRoleFromRecord(rec, undefined);
    if (role) out.push(role);
  }
  return out;
}

function collectBreedEntries(file: Rec): RawRoleRecord[] {
  const breeds = file.breeds;
  if (!Array.isArray(breeds)) return [];
  const out: RawRoleRecord[] = [];
  for (const breedRaw of breeds) {
    const breed = asRec(breedRaw);
    if (!breed) continue;
    const variants = Array.isArray(breed.variants) ? breed.variants : [];
    if (variants.length === 0) {
      const role = extractRoleFromRecord(breed, trimmed(breed.catId) ?? trimmed(breed.id), { breed });
      if (role) out.push(role);
      continue;
    }
    for (const variantRaw of variants) {
      const variant = asRec(variantRaw);
      if (!variant) continue;
      const fallback = (trimmed(breed.catId) ?? trimmed(breed.id)) as string | undefined;
      const role = extractRoleFromRecord(variant, fallback, { breed, variant });
      if (role) out.push(role);
    }
  }
  return out;
}

function collectFromFile(file: unknown): RawRoleRecord[] {
  const rec = asRec(file);
  if (!rec) return [];
  return [
    ...collectArrayEntries(rec, 'cats'),
    ...collectArrayEntries(rec, 'roles'),
    ...collectArrayEntries(rec, 'legacyRoles'),
    ...collectArrayEntries(rec, 'roleTemplates'),
    ...collectBreedEntries(rec),
  ];
}

export function classifyModelFamily(model: string): string {
  const lower = model.toLowerCase();
  if (lower.includes('claude') || lower.includes('opus') || lower.includes('sonnet') || lower.includes('haiku')) {
    return 'claude';
  }
  if (lower.includes('gpt') || lower.includes('codex') || /(^|[^a-z])o[0-9]/.test(lower)) return 'gpt';
  if (lower.includes('gemini')) return 'gemini';
  if (lower.includes('deepseek')) return 'deepseek';
  if (lower.includes('kimi') || lower.includes('moonshot')) return 'kimi';
  if (lower.includes('glm') || lower.includes('zhipu')) return 'glm';
  return 'other';
}

function familyMatches(family: string, model: string): boolean {
  switch (family) {
    case 'claude':
      return /claude|opus|sonnet|haiku/i.test(model);
    case 'gpt':
      return /gpt|codex/i.test(model);
    case 'gemini':
      return /gemini/i.test(model);
    case 'deepseek':
      return /deepseek/i.test(model);
    case 'kimi':
      return /kimi|moonshot/i.test(model);
    case 'glm':
      return /glm|zhipu/i.test(model);
    default:
      return false;
  }
}

function pickAvailable(legacyModel: string, available: readonly string[]): { model: string; reason: string } | null {
  if (available.length === 0) return null;
  const lower = legacyModel.toLowerCase();
  const family = classifyModelFamily(legacyModel);
  if (family !== 'other') {
    const candidates = available.filter((model) => familyMatches(family, model));
    if (candidates.length > 0) {
      // Prefer the same tier within the family when the legacy name carries it.
      const tier = ['opus', 'sonnet', 'haiku', 'codex', 'pro', 'flash', 'mini'].find((word) => lower.includes(word));
      if (tier) {
        const tiered = candidates.find((model) => model.toLowerCase().includes(tier));
        if (tiered) return { model: tiered, reason: 'legacy_model_unavailable_family_match' };
      }
      return { model: candidates[0], reason: 'legacy_model_unavailable_family_match' };
    }
  }
  return { model: available[0], reason: 'legacy_model_unavailable_default' };
}

export function normalizeAvailableModels(models: unknown): string[] {
  if (!Array.isArray(models)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of models) {
    if (typeof item !== 'string') continue;
    const trimmedItem = item.trim();
    if (!trimmedItem) continue;
    const key = trimmedItem.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmedItem);
  }
  return out;
}

export function recommendRoleModelMapping(
  role: LegacyRoleModelInput,
  availableModels: readonly string[],
): LegacyModelMappingRecommendation {
  const available = normalizeAvailableModels(availableModels);
  const legacyModel = (role.legacyModel ?? role.defaultModel ?? '').trim();
  const exact = legacyModel ? available.find((model) => model.toLowerCase() === legacyModel.toLowerCase()) : undefined;
  const modelAvailable = exact !== undefined;

  const chosen = typeof role.modelMapping === 'string' ? role.modelMapping.trim() : '';
  if (chosen) {
    return {
      legacyModel,
      modelAvailable,
      recommendedModel: chosen,
      mappingReason: modelAvailable ? 'explicit_mapping' : 'explicit_mapping_legacy_unavailable',
    };
  }
  if (!legacyModel) {
    return {
      legacyModel,
      modelAvailable: false,
      recommendedModel: available[0] ?? '',
      mappingReason: 'legacy_model_missing',
    };
  }
  if (exact) {
    return {
      legacyModel,
      modelAvailable: true,
      recommendedModel: exact,
      mappingReason: 'legacy_model_available',
    };
  }
  const picked = pickAvailable(legacyModel, available);
  if (!picked) {
    return {
      legacyModel,
      modelAvailable: false,
      recommendedModel: legacyModel,
      mappingReason: 'no_available_models',
    };
  }
  return {
    legacyModel,
    modelAvailable: false,
    recommendedModel: picked.model,
    mappingReason: picked.reason,
  };
}

function readModelsFromFile(path: string): string[] {
  const parsed = readJson(path);
  if ('error' in parsed) return [];
  const rec = asRec(parsed.value);
  if (!rec) return [];
  const out: string[] = [];
  if (Array.isArray(rec.breeds)) {
    for (const breedRaw of rec.breeds) {
      const breed = asRec(breedRaw);
      if (!breed) continue;
      const variants = Array.isArray(breed.variants) ? breed.variants : [];
      for (const variantRaw of variants) {
        const variant = asRec(variantRaw);
        if (!variant) continue;
        for (const value of [variant.defaultModel, variant.legacyModel, asRec(variant.cli)?.model]) {
          if (typeof value === 'string' && value.trim().length > 0) out.push(value.trim());
        }
      }
    }
  }
  for (const key of ['cats', 'roles', 'roleTemplates', 'legacyRoles'] as const) {
    const array = rec[key];
    if (!Array.isArray(array)) continue;
    for (const entryRaw of array) {
      const entry = asRec(entryRaw);
      if (!entry) continue;
      for (const value of [entry.defaultModel, entry.legacyModel, entry.model, asRec(entry.cli)?.model]) {
        if (typeof value === 'string' && value.trim().length > 0) out.push(value.trim());
      }
    }
  }
  return out;
}

/**
 * Usable model names of the active slot's catalog. Precedence:
 *   1. `CAT_CAFE_AVAILABLE_MODELS` comma/newline override
 *   2. active slot catalog/template (`projectRoot`, `CAT_CAFE_CONFIG_ROOT`, `CAT_CAFE_STATE_ROOT`, `CAT_CAFE_PROJECT_ROOT`)
 *   3. stable built-in fallback list
 */
export function readAvailableModels(
  env: Record<string, string | undefined> = process.env,
  projectRoot?: string,
): string[] {
  const override = env.CAT_CAFE_AVAILABLE_MODELS;
  if (typeof override === 'string' && override.trim().length > 0) {
    const models = normalizeAvailableModels(override.split(/[,\n]/u));
    if (models.length > 0) return models;
  }
  const roots: string[] = [];
  const addRoot = (value: string | undefined) => {
    if (!value || !value.trim()) return;
    const resolved = resolve(value.trim());
    if (!roots.includes(resolved)) roots.push(resolved);
  };
  if (projectRoot) addRoot(projectRoot);
  addRoot(env.CAT_CAFE_CONFIG_ROOT);
  addRoot(env.CAT_CAFE_STATE_ROOT);
  addRoot(env.CAT_CAFE_PROJECT_ROOT);
  addRoot(env.CAT_CAFE_DATA_DIR ? resolve(env.CAT_CAFE_DATA_DIR, '..', 'project') : undefined);

  const discovered: string[] = [];
  for (const root of roots) {
    for (const path of [join(root, '.cat-cafe', 'cat-catalog.json'), join(root, 'cat-template.json')]) {
      discovered.push(...readModelsFromFile(path));
    }
    const discoveredNorm = normalizeAvailableModels(discovered);
    if (discoveredNorm.length > 0) return discoveredNorm;
  }
  return [...DEFAULT_AVAILABLE_MODELS];
}

export function readLegacyRoleSourceFiles(root: string): {
  templatePaths: string[];
  catalogPaths: string[];
} {
  const resolvedRoot = resolve(root);
  return {
    catalogPaths: [
      join(resolvedRoot, 'project', '.cat-cafe', 'cat-catalog.json'),
      join(resolvedRoot, '.cat-cafe', 'cat-catalog.json'),
    ],
    templatePaths: [join(resolvedRoot, 'project', 'cat-template.json'), join(resolvedRoot, 'cat-template.json')],
  };
}

/**
 * Parse legacy roles from a source root (READ-ONLY). Catalog entries win over
 * template entries when the same legacyId appears in both.
 */
export async function readLegacyRoles(
  source: Pick<LegacySourceRef, 'root'> | string,
  opts: ReadLegacyRolesOptions = {},
): Promise<LegacyRoleSuggestion[]> {
  const root = typeof source === 'string' ? source : source.root;
  if (!root || typeof root !== 'string') return [];
  const env = opts.env ?? process.env;
  const availableModels = opts.availableModels ?? readAvailableModels(env, opts.projectRoot);
  const files = readLegacyRoleSourceFiles(root);

  const rolesByLegacyId = new Map<string, RawRoleRecord>();
  const fileOrder = [...files.catalogPaths, ...files.templatePaths];
  for (const path of fileOrder) {
    const parsed = readJson(path);
    if ('error' in parsed) continue;
    for (const role of collectFromFile(parsed.value)) {
      if (!rolesByLegacyId.has(role.legacyId)) rolesByLegacyId.set(role.legacyId, role);
    }
  }

  const suggestions: LegacyRoleSuggestion[] = [];
  for (const role of rolesByLegacyId.values()) {
    const mapping = recommendRoleModelMapping(
      { legacyModel: role.legacyModel, defaultModel: role.defaultModel },
      availableModels,
    );
    suggestions.push({
      legacyId: role.legacyId,
      name: role.name,
      displayName: role.displayName,
      nickname: role.nickname,
      roleDescription: role.roleDescription,
      systemPrompt: role.systemPrompt,
      skills: role.skills,
      legacyModel: mapping.legacyModel,
      recommendedModel: mapping.recommendedModel,
      modelAvailable: mapping.modelAvailable,
      mappingReason: mapping.mappingReason,
      deprecatedFields: role.deprecatedFields,
      avatar: role.avatar,
      color: role.color,
      clientId: role.clientId,
      carrier: role.carrier,
      personality: role.personality,
      teamStrengths: role.teamStrengths,
      mentionPatterns: role.mentionPatterns,
      defaultModel: role.defaultModel,
    });
  }
  return suggestions;
}
